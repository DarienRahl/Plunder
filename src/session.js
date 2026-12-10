import fs from 'node:fs';
import { COOKIE_JAR, LOGIN_PROFILE_DIR, SESSION_FILE, SHOP_HOST, ensureDataDir, readJson, writePrivateFile } from './config.js';

// Cloudflare's own cookies (__cf_bm, cf_clearance, ...) are bound to the browser
// that obtained them, so sending them from curl only causes challenges. curl gets
// its own __cf_bm on the first response; Epic only cares about EPIC_* cookies.
const isCloudflareCookie = (name) => /^(__cf|cf_)/i.test(name);

// Converts a Playwright storageState (as written by the login flow) into a
// Netscape cookie file that curl can use with -b/-c. HttpOnly cookies are
// prefixed with "#HttpOnly_" which curl understands.
export function writeCookieJar(storageState, file = COOKIE_JAR) {
  if (file === COOKIE_JAR) ensureDataDir();
  const lines = ['# Netscape HTTP Cookie File', '# Written by Plunder'];
  for (const c of storageState?.cookies || []) {
    if (isCloudflareCookie(c.name)) continue;
    const domain = String(c.domain || '');
    const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const expires = typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : 0;
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const prefix = c.httpOnly ? '#HttpOnly_' : '';
    lines.push([`${prefix}${domain}`, includeSub, c.path || '/', secure, String(expires), c.name, c.value].join('\t'));
  }
  writePrivateFile(file, lines.join('\n') + '\n');
  return file;
}

export function readCookieJar(file = COOKIE_JAR) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const now = Date.now() / 1000;
  const cookies = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const [domainRaw, includeSub, path, secure, expires, name, ...rest] = line.split('\t');
    if (!name) continue;
    const exp = Number(expires);
    if (exp > 0 && exp < now) continue;
    const domain = domainRaw.replace(/^#HttpOnly_/, '');
    const bare = domain.replace(/^\./, '');
    if (SHOP_HOST !== bare && !SHOP_HOST.endsWith(`.${bare}`)) continue;
    if (!'/'.startsWith(path || '/')) continue;
    cookies.push({ name, value: rest.join('\t'), domain, expires: exp, httpOnly: domainRaw.startsWith('#HttpOnly_') });
  }
  return cookies;
}

export function loadSessionMeta() {
  const meta = readJson(SESSION_FILE, null);
  if (!meta) return null;
  return meta;
}

export function sessionMeta() {
  const meta = loadSessionMeta();
  const cookies = readCookieJar();
  if (!meta || cookies.length === 0) return { exists: false };
  const expiries = cookies.map((c) => c.expires).filter((e) => e > 0);
  return {
    exists: true,
    savedAt: meta.savedAt || null,
    cookieNames: cookies.map((c) => c.name),
    expiresSoonest: expiries.length ? Math.min(...expiries) * 1000 : null,
  };
}

export function clearSession() {
  let cleanupError = null;
  for (const f of [SESSION_FILE, COOKIE_JAR]) {
    try {
      fs.unlinkSync(f);
    } catch (err) {
      if (err.code !== 'ENOENT') cleanupError ||= err;
    }
  }
  try {
    fs.rmSync(LOGIN_PROFILE_DIR, { recursive: true, force: true });
  } catch (err) {
    cleanupError ||= err;
  }

  const remaining = [SESSION_FILE, COOKIE_JAR, LOGIN_PROFILE_DIR].filter((entry) => fs.existsSync(entry));
  if (!cleanupError && remaining.length) cleanupError = new Error(`Session data could not be cleared: ${remaining.join(', ')}`);
  if (cleanupError) throw cleanupError;
}

// Fallback when the browser window is blocked by a Cloudflare check: paste the
// raw `cookie:` request header copied from the browser's DevTools.
export function writeCookieJarFromHeader(cookieHeader, { userAgent } = {}) {
  ensureDataDir();
  const lines = ['# Netscape HTTP Cookie File', '# Written by Plunder (manual import)'];
  let count = 0;
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || !value || isCloudflareCookie(name)) continue;
    lines.push(['.fortnite.com', 'TRUE', '/', 'TRUE', '0', name, value].join('\t'));
    count++;
  }
  if (count === 0) return 0;
  writePrivateFile(COOKIE_JAR, lines.join('\n') + '\n');
  const prev = readJson(SESSION_FILE, {}) || {};
  writePrivateFile(SESSION_FILE, JSON.stringify({ ...prev, userAgent: userAgent || prev.userAgent, savedAt: Date.now(), manual: true }, null, 2));
  return count;
}
