import { spawn } from 'node:child_process';
import { BASE_URL, COOKIE_JAR, SESSION_FILE, ensurePrivateFile, readJson } from './config.js';
import { readCookieJar } from './session.js';
import { decodeTurboStream } from './turbo-stream.js';

const FALLBACK_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class EpicError extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.name = 'EpicError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const STATUS_MARKER = '\n__PLUNDER_STATUS__';
const RETRY_MARKER = '\n__PLUNDER_RETRY__';

// Node's fetch is rejected by Cloudflare's bot challenge (TLS fingerprint);
// curl goes through untouched, so it is the default HTTP transport. Electron
// passes a transport built on session.fetch instead (Chromium's own stack).
function curl(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'curl',
      ['-sS', '--compressed', '--max-time', '60', '-H', 'Expect:', ...args, '-w', `${STATUS_MARKER}%{http_code}${RETRY_MARKER}%header{retry-after}`],
      { windowsHide: true },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new EpicError(`Could not run curl: ${e.message}`, 'network')));
    child.on('close', (code) => {
      try {
        // curl may update its cookie jar itself; reassert the file boundary
        // before the request result is exposed to the rest of the app.
        ensurePrivateFile(COOKIE_JAR);
      } catch (err) {
        return reject(new EpicError(`Could not secure the saved session: ${err.message}`, 'session'));
      }
      if (code !== 0) return reject(new EpicError(`curl exited with ${code}: ${err.replace(/WARNING:[^\n]*/g, '').trim()}`, 'network'));
      const idx = out.lastIndexOf(STATUS_MARKER);
      if (idx === -1) return reject(new EpicError('Unexpected curl output.', 'parse'));
      const tail = out.slice(idx + STATUS_MARKER.length);
      const rIdx = tail.indexOf(RETRY_MARKER);
      const status = Number((rIdx === -1 ? tail : tail.slice(0, rIdx)).trim());
      const retryAfter = rIdx === -1 ? '' : tail.slice(rIdx + RETRY_MARKER.length).trim();
      resolve({ status, body: out.slice(0, idx), retryAfter });
    });
    child.stdin.end(input || '');
  });
}

function handleResponse({ status, body: text, retryAfter }) {
  if ([301, 302, 303, 307, 308].includes(status)) {
    throw new EpicError('Session expired (redirected to login).', 'not_logged_in', { status });
  }
  if (status === 401 || status === 403) {
    const challenged = /cf_challenge|Just a moment|cf-mitigated/i.test(text);
    throw new EpicError(
      challenged ? 'Cloudflare is blocking requests right now. Give it a minute.' : 'Epic rejected the session (401/403). Log in again.',
      challenged ? 'http' : 'not_logged_in',
      { status },
    );
  }
  if (status === 429) {
    const seconds = Number(retryAfter);
    throw new EpicError('Epic is rate limiting requests (429). Backing off.', 'rate_limited', {
      status,
      retryAfter: Number.isFinite(seconds) && seconds > 0 ? seconds : 300,
    });
  }
  if (status >= 500) throw new EpicError(`Epic server error (${status}).`, 'http', { status });
  if (status >= 400) throw new EpicError(`HTTP ${status}: ${text.slice(0, 200)}`, 'http', { status });
  try {
    return decodeTurboStream(text);
  } catch (err) {
    throw new EpicError(`Could not parse Epic response (${err.message}).`, 'parse', { snippet: text.slice(0, 200) });
  }
}

/**
 * @param {{ transport?: (pathname: string, init: { method: string, body: string|null, headers: Record<string,string> }) => Promise<{status:number, body:string, retryAfter?:string}> }} options
 */
export function createClient({ transport = null } = {}) {
  const ua = readJson(SESSION_FILE, {})?.userAgent || FALLBACK_UA;

  let doRequest;
  if (transport) {
    doRequest = async (pathname, { method = 'GET', body = null } = {}) => {
      const headers = { accept: '*/*', 'accept-language': 'en-GB,en;q=0.9' };
      if (body !== null) headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      const res = await transport(pathname, { method, body, headers });
      return handleResponse(res);
    };
  } else {
    if (readCookieJar().length === 0) throw new EpicError('No session cookies. Log in first.', 'not_logged_in');
    const common = [
      '-b', COOKIE_JAR,
      '-c', COOKIE_JAR,
      '-H', `User-Agent: ${ua}`,
      '-H', 'Accept: */*',
      '-H', 'Accept-Language: en-GB,en;q=0.9',
      '-H', `Referer: ${BASE_URL}/item-shop`,
    ];
    let chain = Promise.resolve();
    const serialized = (fn) => {
      const next = chain.then(fn, fn);
      chain = next.catch(() => {});
      return next;
    };
    doRequest = (pathname, { method = 'GET', body = null } = {}) =>
      serialized(async () => {
        const args = [...common, '-X', method, `${BASE_URL}${pathname}`];
        if (body !== null) {
          args.push('-H', `Origin: ${BASE_URL}`, '-H', 'Content-Type: application/x-www-form-urlencoded;charset=UTF-8', '--data-binary', '@-');
        }
        return handleResponse(await curl(args, { input: body }));
      });
  }

  return {
    getShop: () => doRequest('/item-shop.data'),
    getOffer: (urlName) => doRequest(`/item-shop/offers/${encodeURIComponent(urlName)}.data`),
    async purchase(offerId, expectedTotalPrice = 0) {
      const csrfDoc = await doRequest('/item-shop/resources/csrf-token.data?_routes=routes%2Fitem-shop.resources.csrf-token');
      const csrfToken = csrfDoc?.['routes/item-shop.resources.csrf-token']?.data?.csrfToken;
      if (!csrfToken) throw new EpicError('No CSRF token in response.', 'parse');
      const body = new URLSearchParams({ csrfToken, offerId, expectedTotalPrice: String(expectedTotalPrice) }).toString();
      const doc = await doRequest('/item-shop/purchase.data', { method: 'POST', body });
      const data = doc?.data || doc;
      const ok = data?.success === true;
      const notifications = Array.isArray(data?.notifications) ? data.notifications : [];
      const loot = notifications
        .map((n) => n?.lootResult?.items)
        .flat()
        .filter(Boolean)
        .map((i) => i.itemType);
      const error = data?.error ?? data?.message ?? null;
      return {
        ok,
        loot,
        notifications,
        error: error === null || error === undefined ? null : typeof error === 'string' ? error : JSON.stringify(error),
        raw: data,
      };
    },
  };
}
