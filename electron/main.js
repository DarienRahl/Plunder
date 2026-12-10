import electron from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { app, BrowserWindow, Menu, session, shell } = electron;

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
  return (pathname, { method, body, headers }) =>
    withSessionRequest(async () => {
      const res = await ses.fetch(`${BASE_URL}${pathname}`, {
        method,
        headers,
        body: body ?? undefined,
        redirect: 'manual',
        credentials: 'include',
      });
      return { status: res.status, body: await res.text(), retryAfter: res.headers.get('retry-after') || '' };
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
    return state;
  });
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

  const win = new BrowserWindow({
    width: 1120,
    height: 840,
    title: 'Sign in to Epic Games',
    icon: ICON,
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

  onStatus?.('Sign in window is open. Log in with your Epic account (2FA and all).', 'info');
  win.loadURL(`${BASE_URL}/item-shop`);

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

    if (await hasEpicSession()) await captureSession().catch(() => {});
    plunderer.log('info', 'Plunder is ready. Press Log in if the shop does not load.');

    app.on('before-quit', () => server.close());
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
