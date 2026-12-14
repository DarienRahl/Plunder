import electron from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { app, BrowserWindow, Menu, safeStorage, session, shell } = electron;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The server modules resolve their data folder at import time, so decide where
// it lives first: inside the app's userData folder once packaged, ./data in dev.
if (app.isPackaged) app.setName('Plunder');
process.env.PLUNDER_DATA_DIR ||= app.isPackaged ? app.getPath('userData') : path.join(__dirname, '..', 'data');

const [{ startServer }, { BASE_URL, DATA_DIR, SESSION_FILE, ensureDataDir, writePrivateFile }, { clearSession, writeCookieJar }] = await Promise.all([
  import('../src/server.js'),
  import('../src/config.js'),
  import('../src/session.js'),
]);
ensureDataDir();

const PARTITION = 'persist:plunder';
// Every Epic cookie of the login partition (fortnite.com and the epicgames.com
// SSO cookies), encrypted with the OS keychain/DPAPI where available. Chromium
// drops session cookies when the app quits, and fortnite.com's auth cookie is
// one, so without this every restart meant logging in again.
const COOKIE_SNAPSHOT = path.join(DATA_DIR, 'epic-session.json');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chromeVersion = process.versions.chrome || '140.0.0.0';
const platform =
  process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : process.platform === 'linux' ? 'X11; Linux x86_64' : 'Windows NT 10.0; Win64; x64';
// Present as a stock Chrome instead of Electron/xx so Cloudflare and Epic see a normal browser.
const UA = `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;

let mainWindow = null;
let loginWindow = null;
let activeLoginFinished = null;
let loginGeneration = 0;
let sessionRequestsEnabled = true;
let activeSessionRequests = 0;
const sessionIdleWaiters = new Set();

const epicSession = () => session.fromPartition(PARTITION);

function sessionUnavailable() {
  const err = new Error('Not logged in to fortnite.com.');
  err.code = 'not_logged_in';
  return err;
}

async function withSessionRequest(request) {
  if (!sessionRequestsEnabled) throw sessionUnavailable();
  activeSessionRequests++;
  try {
    return await request();
  } finally {
    activeSessionRequests--;
    if (activeSessionRequests === 0) {
      for (const resolve of sessionIdleWaiters) resolve();
      sessionIdleWaiters.clear();
    }
  }
}

async function disableSessionRequests() {
  sessionRequestsEnabled = false;
  if (activeSessionRequests === 0) return;
  await new Promise((resolve) => sessionIdleWaiters.add(resolve));
}

function isEpicUrl(url) {
  try {
    const { hostname } = new URL(url);
    return /(^|\.)(epicgames\.com|fortnite\.com|unrealengine\.com)$/.test(hostname);
  } catch {
    return false;
  }
}

// Chromium's own network stack with the login session's cookies. No jar juggling.
function createTransport() {
  const ses = epicSession();
  const send = async (pathname, { method, body, headers }) => {
    let res;
    try {
      res = await ses.fetch(`${BASE_URL}${pathname}`, {
        method,
        headers,
        body: body ?? undefined,
        redirect: 'manual',
        credentials: 'include',
      });
    } catch (err) {
      // Electron's session.fetch rejects a redirect with redirect: 'manual'
      // ("Redirect was cancelled") instead of returning the 3xx response.
      // For fortnite.com that redirect means the session has expired.
      if (/redirect/i.test(String(err?.message))) return { status: 302, body: '', retryAfter: '' };
      throw err;
    }
    return { status: res.status, body: await res.text(), retryAfter: res.headers.get('retry-after') || '' };
  };
  return (pathname, init) =>
    withSessionRequest(async () => {
      let res = await send(pathname, init);
      // fortnite.com redirects to the login page once its short-lived auth
      // cookie has expired. The epicgames.com SSO cookies can usually mint a
      // new one without any input, so try that before calling it logged out.
      // Never for a purchase: the CSRF token belonged to the old session.
      if (REDIRECT_STATUSES.has(res.status) && init.method === 'GET' && (await silentRelogin())) {
        res = await send(pathname, init);
      }
      if (res.status === 200) scheduleCookieSnapshot();
      return res;
    });
}

// The image CDNs only serve requests referred from fortnite.com, so the local
// image proxy fetches them through the login session with that referer set.
const IMAGE_URL_PATTERNS = ['*://ucs-images.fortnite.com/*', '*://*.epicgames.com/*', '*://*.unrealengine.com/*', '*://*.fortnite.com/*'];
const IMAGE_HOSTS = /(ucs-images\.fortnite\.com|^cosmo\.|cdn\d*\.(epicgames|unrealengine)\.com|cms-assets\.unrealengine\.com)/;
function spoofImageReferer(ses) {
  ses.webRequest.onBeforeSendHeaders({ urls: IMAGE_URL_PATTERNS }, (details, callback) => {
    let host = '';
    try {
      host = new URL(details.url).hostname;
    } catch {
      // leave as is
    }
    const requestHeaders = IMAGE_HOSTS.test(host)
      ? { ...details.requestHeaders, Referer: 'https://www.fortnite.com/item-shop' }
      : details.requestHeaders;
    callback({ requestHeaders });
  });
}

function createImageFetcher() {
  const ses = epicSession();
  return (url, { canonicalizeUrl, maxBytes }) =>
    withSessionRequest(async () => {
      let current = canonicalizeUrl(url);
      if (!current) return { status: 400, type: 'text/plain', body: Buffer.alloc(0) };

      for (let redirects = 0; redirects <= 5; redirects++) {
        const res = await ses.fetch(current, { credentials: 'include', redirect: 'manual' });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get('location');
          await res.body?.cancel();
          if (!location || redirects === 5) return { status: 508, type: 'text/plain', body: Buffer.alloc(0) };
          let next;
          try {
            next = canonicalizeUrl(new URL(location, current).href);
          } catch {
            next = null;
          }
          if (!next) return { status: 400, type: 'text/plain', body: Buffer.alloc(0) };
          current = next;
          continue;
        }

        const type = res.headers.get('content-type') || '';
        if (res.status !== 200) {
          await res.body?.cancel();
          return { status: res.status, type, body: Buffer.alloc(0) };
        }

        const declaredBytes = Number(res.headers.get('content-length'));
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          await res.body?.cancel();
          return { status: 413, type: 'text/plain', body: Buffer.alloc(0) };
        }

        const chunks = [];
        let bytes = 0;
        const reader = res.body?.getReader();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxBytes) {
              await reader.cancel();
              return { status: 413, type: 'text/plain', body: Buffer.alloc(0) };
            }
            chunks.push(Buffer.from(value));
          }
        }
        return { status: res.status, type, body: Buffer.concat(chunks, bytes) };
      }

      return { status: 508, type: 'text/plain', body: Buffer.alloc(0) };
    });
}

async function captureSession() {
  return withSessionRequest(async () => {
    const ses = epicSession();
    const cookies = await ses.cookies.get({ url: 'https://www.fortnite.com' });
    const state = {
      cookies: cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.session ? -1 : c.expirationDate,
        httpOnly: c.httpOnly,
        secure: c.secure,
      })),
      userAgent: UA,
      savedAt: Date.now(),
      manual: false,
    };
    writePrivateFile(SESSION_FILE, JSON.stringify(state, null, 2));
    writeCookieJar(state);
    await snapshotCookies();
    return state;
  });
}

const isEpicCookie = (c) => /(^|\.)(fortnite\.com|epicgames\.com)$/.test(String(c.domain || '').replace(/^\./, ''));

async function snapshotCookies() {
  const cookies = (await epicSession().cookies.get({})).filter(isEpicCookie);
  if (!cookies.some(isRealSessionCookie)) return false;
  const json = JSON.stringify(cookies);
  const encrypted = safeStorage.isEncryptionAvailable();
  const data = encrypted ? safeStorage.encryptString(json).toString('base64') : json;
  writePrivateFile(COOKIE_SNAPSHOT, JSON.stringify({ v: 1, encrypted, savedAt: Date.now(), data }));
  return true;
}

let snapshotTimer = null;
function scheduleCookieSnapshot() {
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    if (sessionRequestsEnabled) snapshotCookies().catch(() => {});
  }, 30_000);
}

function readCookieSnapshot() {
  let file;
  try {
    file = JSON.parse(fs.readFileSync(COOKIE_SNAPSHOT, 'utf8'));
  } catch {
    // No snapshot yet: fall back to the fortnite.com cookies older versions kept.
    try {
      const legacy = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      return Array.isArray(legacy.cookies) ? legacy.cookies.map((c) => ({ ...c, hostOnly: !String(c.domain).startsWith('.') })) : [];
    } catch {
      return [];
    }
  }
  try {
    const json = file.encrypted ? safeStorage.decryptString(Buffer.from(file.data, 'base64')) : file.data;
    const cookies = JSON.parse(json);
    return Array.isArray(cookies) ? cookies : [];
  } catch {
    return [];
  }
}

// Put back saved cookies the partition lost (session cookies after a restart),
// without overwriting any that are still there and may be newer.
async function restoreCookies() {
  const ses = epicSession();
  const present = new Set((await ses.cookies.get({})).map((c) => `${c.domain}|${c.path}|${c.name}`));
  const now = Date.now() / 1000;
  let restored = 0;
  for (const c of readCookieSnapshot()) {
    if (!c?.name || !isEpicCookie(c)) continue;
    const expires = c.expirationDate ?? (c.expires > 0 ? c.expires : undefined);
    if (expires && expires < now) continue;
    if (present.has(`${c.domain}|${c.path || '/'}|${c.name}`)) continue;
    const host = String(c.domain).replace(/^\./, '');
    try {
      await ses.cookies.set({
        url: `https://${host}${c.path || '/'}`,
        name: c.name,
        value: c.value,
        ...(c.hostOnly ? {} : { domain: c.domain }),
        path: c.path || '/',
        secure: c.secure !== false,
        httpOnly: !!c.httpOnly,
        ...(expires ? { expirationDate: expires } : {}),
        ...(c.sameSite && c.sameSite !== 'unspecified' ? { sameSite: c.sameSite } : {}),
      });
      restored++;
    } catch {
      // A cookie Chromium refuses is simply not restored.
    }
  }
  return restored;
}

// fortnite.com's own auth cookie is short-lived; while the epicgames.com SSO
// cookies are valid, opening the sign-in route in a hidden window gets a fresh
// one with no input. Gives up after 30 s; deduplicated and rate limited.
let silentReloginPromise = null;
let lastSilentRelogin = 0;
function silentRelogin() {
  if (silentReloginPromise) return silentReloginPromise;
  if (!sessionRequestsEnabled || (loginWindow && !loginWindow.isDestroyed())) return Promise.resolve(false);
  // Only renew a session the user had: never after Log out or before a first login.
  if (!fs.existsSync(COOKIE_SNAPSHOT) && !fs.existsSync(SESSION_FILE)) return Promise.resolve(false);
  if (Date.now() - lastSilentRelogin < 10 * 60_000) return Promise.resolve(false);
  lastSilentRelogin = Date.now();
  const generation = loginGeneration;
  silentReloginPromise = (async () => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (!isEpicUrl(url)) event.preventDefault();
    });
    try {
      win.loadURL(`${BASE_URL}/item-shop/login`).catch(() => {});
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && generation === loginGeneration && sessionRequestsEnabled) {
        await sleep(2000);
        if ((await hasEpicSession()) && (await verifyWithEpic())) {
          await snapshotCookies().catch(() => {});
          return true;
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      if (!win.isDestroyed()) win.destroy();
      silentReloginPromise = null;
    }
  })();
  return silentReloginPromise;
}

// fortnite.com hands anonymous visitors a cookie named EPIC_AUTH_SKIP_<clientId>,
// so the name alone proves nothing. The real session cookie is EPIC_AUTH_<clientId>
// with a long eg1 token as its value.
function isRealSessionCookie(c) {
  return /^EPIC_AUTH_(?!SKIP_)/.test(c.name) && typeof c.value === 'string' && c.value.length > 20;
}

async function hasEpicSession() {
  const cookies = await epicSession().cookies.get({ url: 'https://www.fortnite.com' });
  return cookies.some(isRealSessionCookie);
}

// Ask Epic itself: the CSRF resource only carries a token for a signed-in session.
async function verifyWithEpic() {
  try {
    const res = await epicSession().fetch(
      `${BASE_URL}/item-shop/resources/csrf-token.data?_routes=routes%2Fitem-shop.resources.csrf-token`,
      { redirect: 'manual', credentials: 'include' },
    );
    if (res.status !== 200) return false;
    const text = await res.text();
    return /"csrfToken"/.test(text);
  } catch {
    return false;
  }
}

async function electronLogin({ onStatus } = {}) {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return { ok: false };
  }
  const generation = ++loginGeneration;
  const ses = epicSession();
  ses.setUserAgent(UA);
  // An expired fortnite.com auth cookie can leave the shop page stuck half
  // signed in. Drop it (only that one; the epicgames.com SSO cookies stay, so
  // Epic may sign you straight back in) and start the page clean.
  try {
    if ((await hasEpicSession()) && !(await verifyWithEpic())) {
      for (const c of await ses.cookies.get({ url: BASE_URL })) {
        if (/^EPIC_AUTH/.test(c.name)) await ses.cookies.remove(BASE_URL, c.name);
      }
      onStatus?.('The saved session had expired, cleared it.', 'info');
    }
  } catch {
    // best effort
  }

  const win = new BrowserWindow({
    width: 1120,
    height: 840,
    title: 'Sign in to Epic Games',
    icon: ICON,
    center: true,
    autoHideMenuBar: true,
    backgroundColor: '#0b0f1e',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  loginWindow = win;
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isEpicUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  // Say why the page is blank instead of leaving an empty window.
  let reloads = 0;
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 is a navigation replaced by a redirect
    onStatus?.(`Sign-in page failed to load: ${description || code} (${url}).`, 'warn');
    if (reloads++ < 2) setTimeout(() => !win.isDestroyed() && win.loadURL(`${BASE_URL}/item-shop`).catch(() => {}), 3000);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    onStatus?.(`Sign-in window crashed (${details.reason}). Close it and press Log in again.`, 'error');
  });
  win.webContents.on('did-navigate', (_event, url) => {
    try {
      const { host, pathname } = new URL(url);
      onStatus?.(`Sign-in window: ${host}${pathname}`, 'info');
    } catch {
      // ignore
    }
  });

  onStatus?.('Sign in window is open. Log in with your Epic account (2FA and all).', 'info');
  win.show();
  win.moveTop();
  win.focus();
  win.loadURL(`${BASE_URL}/item-shop`).catch(() => {});

  let markFinished;
  const finished = new Promise((resolve) => {
    markFinished = resolve;
  });
  activeLoginFinished = finished;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = async (ok) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (win && !win.isDestroyed()) win.close();
      loginWindow = null;
      let authenticated = ok && generation === loginGeneration;
      try {
        if (authenticated) {
          sessionRequestsEnabled = true;
          try {
            await captureSession();
            onStatus?.('Logged in. Session saved.', 'success');
          } catch (err) {
            onStatus?.(`Logged in, but saving the session failed: ${err.message}`, 'warn');
          }
        }
        authenticated = authenticated && generation === loginGeneration;
        resolve({ ok: authenticated });
      } finally {
        markFinished();
        if (activeLoginFinished === finished) activeLoginFinished = null;
      }
    };

    let verifying = false;
    timer = setInterval(async () => {
      if (settled || verifying) return;
      try {
        if (!(await hasEpicSession())) return;
        verifying = true;
        await sleep(2500); // let the auth callback finish writing cookies
        onStatus?.('Found a session cookie, checking it with Epic...', 'info');
        if (await hasEpicSession() && (await verifyWithEpic())) {
          await finish(true);
        } else {
          onStatus?.('Epic says that is not a real session yet, keep going in the window.', 'warn');
          verifying = false;
        }
      } catch {
        verifying = false;
      }
    }, 2000);

    win.on('closed', () => finish(false));
  });
}

async function electronLogout() {
  loginGeneration++;
  await disableSessionRequests();

  const finished = activeLoginFinished;
  if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
  if (finished) await finished;

  const ses = epicSession();
  let cleanupError = null;
  for (const cleanup of [() => ses.clearStorageData(), () => ses.clearCache(), () => ses.clearAuthCache()]) {
    try {
      await cleanup();
    } catch (err) {
      cleanupError ||= err;
    }
  }
  try {
    const remainingCookies = await ses.cookies.get({});
    if (remainingCookies.length !== 0) cleanupError ||= new Error('Electron session cookies could not be cleared.');
  } catch (err) {
    cleanupError ||= err;
  }
  clearTimeout(snapshotTimer);
  snapshotTimer = null;
  try {
    fs.rmSync(COOKIE_SNAPSHOT, { force: true });
  } catch (err) {
    cleanupError ||= err;
  }
  try {
    clearSession();
  } catch (err) {
    cleanupError ||= err;
  }
  if (cleanupError) throw cleanupError;
}

function createMainWindow(port, capability) {
  const appOrigin = `http://127.0.0.1:${port}`;
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 940,
    minWidth: 980,
    minHeight: 640,
    title: 'Plunder',
    icon: ICON,
    backgroundColor: '#090c17',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let destinationOrigin = '';
    try {
      destinationOrigin = new URL(url).origin;
    } catch {
      // Treat malformed destinations as external.
    }
    if (destinationOrigin !== appOrigin) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });
  mainWindow.loadURL(`${appOrigin}/#capability=${encodeURIComponent(capability)}`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  Menu.setApplicationMenu(null);

  app.whenReady().then(async () => {
    app.setAppUserModelId('app.plunder.desktop');
    session.defaultSession.setUserAgent(UA);
    epicSession().setUserAgent(UA);
    spoofImageReferer(epicSession());
    // Bring back last run's session before the first shop fetch.
    const restored = await restoreCookies().catch(() => 0);

    const { server, plunderer, port, capability } = await startServer({
      port: 0,
      quiet: true,
      loginProvider: electronLogin,
      logoutProvider: electronLogout,
      transport: createTransport(),
      imageFetcher: createImageFetcher(),
    });
    fs.writeFileSync(path.join(DATA_DIR, 'port.txt'), String(port));
    createMainWindow(port, capability);

    if (restored) plunderer.log('info', `Restored the saved session (${restored} cookies).`);
    if (await hasEpicSession()) await captureSession().catch(() => {});
    plunderer.log('info', 'Plunder is ready. Press Log in if the shop does not load.');

    setInterval(() => {
      if (sessionRequestsEnabled) snapshotCookies().catch(() => {});
    }, 15 * 60_000);

    let snapshotOnQuit = true;
    app.on('before-quit', (event) => {
      if (snapshotOnQuit && sessionRequestsEnabled) {
        snapshotOnQuit = false;
        event.preventDefault();
        snapshotCookies()
          .catch(() => {})
          .finally(() => app.quit());
        return;
      }
      server.close();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
