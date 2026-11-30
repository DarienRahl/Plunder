import express from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Plunderer } from './redeem.js';
import { PORT, PUBLIC_DIR } from './config.js';
import { sessionMeta, writeCookieJarFromHeader } from './session.js';
import { createImageStore } from './images.js';

export function startServer({ port = PORT, loginProvider = null, logoutProvider = null, transport = null, imageFetcher = null, quiet = false } = {}) {
  const plunderer = new Plunderer({ loginProvider });
  if (transport) plunderer.setTransport(transport);
  const images = createImageStore(imageFetcher ? { fetcher: imageFetcher } : {});
  const capability = randomBytes(32).toString('base64url');

  const app = express();
  app.use((req, res, next) => {
    const localOrigin = `http://127.0.0.1:${req.socket.localPort}`;
    const requestPath = (req.path.replace(/\/+$/, '') || '/').toLowerCase();
    const apiPath = requestPath === '/api' || requestPath.startsWith('/api/');
    const protectedPath = requestPath === '/img' || apiPath;

    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    if (req.get('host') !== localOrigin.slice('http://'.length)) {
      return res.status(421).json({ error: 'Invalid local server host.' });
    }
    if (!protectedPath) return next();

    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    if ((origin && origin !== localOrigin) || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
      return res.status(403).json({ error: 'Cross-site requests are not allowed.' });
    }

    const queryCapability = req.method === 'GET' && ['/img', '/api/events'].includes(requestPath) ? req.query.capability : null;
    const suppliedCapability = req.get('x-plunder-capability') || queryCapability;
    const supplied = typeof suppliedCapability === 'string' ? Buffer.from(suppliedCapability) : Buffer.alloc(0);
    const expected = Buffer.from(capability);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.status(401).json({ error: 'A valid launch capability is required.' });
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const mediaType = String(req.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
      if (origin !== localOrigin) return res.status(403).json({ error: 'Mutation origin is required.' });
      if (req.get('x-plunder-request') !== '1') return res.status(403).json({ error: 'Mutation confirmation header is required.' });
      if (mediaType !== 'application/json') return res.status(415).json({ error: 'Mutations require application/json.' });
    }

    if (apiPath) res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(PUBLIC_DIR));

  const sseClients = new Set();
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  };

  plunderer.on('log', (d) => broadcast('log', d));
  plunderer.on('progress', (d) => broadcast('progress', d));
  plunderer.on('shop', (d) => broadcast('shop', d));
  plunderer.on('claimed', (d) => broadcast('claimed', d));
  plunderer.on('status', (d) => broadcast('status', d));

  const status = () => plunderer.summary(sessionMeta());
  const fail = (res, err) => {
    const code = err.code === 'not_logged_in' ? 401 : err.code === 'rate_limited' ? 429 : 500;
    res.status(code).json({ error: err.message, code: err.code || 'error' });
  };

  app.get('/api/status', (req, res) => res.json(status()));

  app.get('/api/debug/offer', (req, res) => {
    const node = plunderer.findRawOffer(String(req.query.title || ''));
    if (!node) return res.status(404).json({ error: 'not found' });
    res.json(node);
  });

  // Offer detail (what the website shows when you click a tile).
  app.get('/api/offer/:urlName', async (req, res) => {
    try {
      res.json(await plunderer.getOffer(req.params.urlName));
    } catch (err) {
      fail(res, err);
    }
  });

  // Item images are proxied and cached locally (see images.js).
  app.get('/img', async (req, res) => {
    const url = String(req.query.u || '');
    try {
      const img = await images.get(url);
      if (img.status !== 200) {
        const status = [400, 413, 415, 503].includes(img.status) ? img.status : 502;
        if (status === 503) res.set('Retry-After', '1');
        return res.status(status).end();
      }
      res.set('Content-Type', img.type || 'application/octet-stream');
      res.set('Cache-Control', 'public, max-age=86400');
      res.send(img.body);
    } catch {
      res.status(502).end();
    }
  });

  app.get('/api/shop', async (req, res) => {
    try {
      res.json(await plunderer.refreshShop({ force: req.query.force === '1' }));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/refresh', async (req, res) => {
    try {
      res.json(await plunderer.refreshShop({ force: true }));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/redeem', async (req, res) => {
    try {
      const { offerIds, allEligible = false, retryFailed = true } = req.body || {};
      const redeemAll = allEligible === true && offerIds === undefined;
      const explicitSelection = allEligible === false && Array.isArray(offerIds) && offerIds.length > 0 && offerIds.every((id) => typeof id === 'string' && id.length > 0);
      if (!redeemAll && !explicitSelection) {
        return res.status(400).json({ error: 'Choose offerIds or explicitly confirm allEligible.' });
      }
      if (plunderer.isRunning) return res.status(409).json({ error: 'A plunder run is already in progress.' });
      res.status(202).json({ started: true });
      await plunderer.runRedeem({ offerIds: redeemAll ? null : offerIds, retryFailed, source: 'manual' });
    } catch (err) {
      if (!res.headersSent) fail(res, err);
      else plunderer.log('error', `Plunder failed to start: ${err.message}`);
    }
  });

  app.post('/api/stop', (req, res) => {
    res.json({ stopped: plunderer.stop() });
  });

  app.post('/api/settings', async (req, res) => {
    try {
      res.json(await plunderer.setSettings(req.body || {}));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/login', async (req, res) => {
    if (plunderer.loginBusy) return res.status(409).json({ error: 'A login window is already open.' });
    if (plunderer.isLoggingOut) return res.status(409).json({ error: 'Logout is still in progress.' });
    res.status(202).json({ started: true });
    plunderer.login().catch((err) => plunderer.log('error', `Login failed: ${err.message}`));
  });

  app.post('/api/logout', async (req, res) => {
    try {
      const clearCredentials = logoutProvider || (await import('./login.js')).clearLoginSession;
      await plunderer.logout(clearCredentials);
      plunderer.log('info', 'Logged out and cleared the saved browser session.');
      broadcast('status', status());
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  // Manual fallback: paste the Cookie request header from the browser's DevTools.
  app.post('/api/cookies', async (req, res) => {
    try {
      if (plunderer.isLoggingOut) return res.status(409).json({ error: 'Logout is still in progress.' });
      const { cookieHeader = '', userAgent } = req.body || {};
      const count = writeCookieJarFromHeader(cookieHeader, { userAgent });
      if (!count) return res.status(400).json({ error: 'No cookies found. Paste the whole cookie: header value.' });
      plunderer.resumeAuthentication();
      plunderer.log('info', `Imported ${count} cookies by hand.`);
      const shop = await plunderer.refreshShop({ force: true });
      if (!shop) return res.status(401).json({ error: 'Cookies saved, but Epic says you are not logged in.' });
      plunderer.log('success', `Logged in as ${shop.account.displayName || 'pirate'} (imported cookies).`);
      broadcast('status', status());
      res.json({ ok: true, displayName: shop.account.displayName });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ status: status(), shop: plunderer.shop, logs: plunderer.logs.slice(-100) })}\n\n`);
    sseClients.add(res);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      const launchUrl = `http://127.0.0.1:${actualPort}/#capability=${encodeURIComponent(capability)}`;
      if (!quiet) console.log(`\n  Plunder running at ${launchUrl}\n`);
      plunderer.refreshShop().catch((err) => {
        if (err.code === 'not_logged_in') plunderer.log('warn', 'Not logged in yet. Open the app and press Log in.');
        else plunderer.log('error', `Initial shop refresh failed: ${err.message}`);
      });
      resolve({ server, plunderer, port: actualPort, capability, launchUrl });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer({ port: PORT });
}
