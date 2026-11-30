import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IMG_CACHE_DIR, readJson, SESSION_FILE } from './config.js';

const ALLOWED_HOSTS = /(^|\.)(ucs-images\.fortnite\.com|fortnite\.com|epicgames\.com|unrealengine\.com)$/;
const ALLOWED_IMAGE_TYPES = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_CONCURRENT = 3;
const MAX_WAITING = 32;
const MAX_PENDING_REQUESTS = MAX_CONCURRENT + MAX_WAITING;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ITEMS = 1024;
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60_000;
const FAILURE_CACHE_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;
const MAX_CURL_METADATA_BYTES = 16 * 1024;
const MAX_CURL_ERROR_BYTES = 16 * 1024;
const SPACING_MS = 250;
const CURL_MARKER = '\n__PLUNDER_IMAGE_META__';

export function canonicalizeImageUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hostname.startsWith('.')) return null;
    if (!ALLOWED_HOSTS.test(url.hostname)) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function isAllowedImageUrl(url) {
  return canonicalizeImageUrl(url) !== null;
}

function normalizeImageType(value) {
  const type = String(value || '').split(';', 1)[0].trim().toLowerCase();
  return ALLOWED_IMAGE_TYPES.has(type) ? type : null;
}

function curlOnce(url, maxBytes) {
  const ua = readJson(SESSION_FILE, {})?.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  return new Promise((resolve, reject) => {
    const child = spawn(
      'curl',
      [
        '-sS',
        '--max-time',
        '45',
        '--max-filesize',
        String(maxBytes),
        '--proto',
        '=https',
        '-H',
        `User-Agent: ${ua}`,
        '-H',
        'Referer: https://www.fortnite.com/item-shop',
        '-w',
        `${CURL_MARKER}\n__CT__%{content_type}\n__STATUS__%{http_code}\n__REDIRECT__%{redirect_url}`,
        url,
      ],
      { windowsHide: true },
    );
    const chunks = [];
    let outputBytes = 0;
    let stderr = '';
    let oversized = false;
    let settled = false;

    child.stdout.on('data', (chunk) => {
      if (oversized) return;
      outputBytes += chunk.length;
      if (outputBytes > maxBytes + MAX_CURL_METADATA_BYTES) {
        oversized = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length >= MAX_CURL_ERROR_BYTES) return;
      stderr += chunk.toString('utf8', 0, MAX_CURL_ERROR_BYTES - stderr.length);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (oversized || code === 63) {
        resolve({ status: 413, type: 'text/plain', body: Buffer.alloc(0), redirect: '' });
        return;
      }
      if (code !== 0) {
        reject(new Error(`curl ${code}: ${stderr.trim()}`));
        return;
      }

      const output = Buffer.concat(chunks, outputBytes);
      const marker = output.lastIndexOf(CURL_MARKER);
      if (marker === -1) {
        reject(new Error('Unexpected curl output'));
        return;
      }
      const tail = output.subarray(marker).toString('utf8');
      const body = output.subarray(0, marker);
      const status = Number((tail.match(/\n__STATUS__(\d+)/) || [])[1] || 0);
      const type = (tail.match(/\n__CT__([^\r\n]*)/) || [])[1] || '';
      const redirect = (tail.match(/\n__REDIRECT__([^\r\n]*)/) || [])[1] || '';
      if (body.length > maxBytes) {
        resolve({ status: 413, type: 'text/plain', body: Buffer.alloc(0), redirect: '' });
        return;
      }
      resolve({ status, type, body, redirect });
    });
  });
}

async function curlFetcher(url, { maxBytes = MAX_IMAGE_BYTES, canonicalizeUrl = canonicalizeImageUrl } = {}) {
  let current = canonicalizeUrl(url);
  if (!current) return { status: 400, type: 'text/plain', body: Buffer.alloc(0) };

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const result = await curlOnce(current, maxBytes);
    if (!REDIRECT_STATUSES.has(result.status) || !result.redirect) return result;
    if (redirects === MAX_REDIRECTS) return { status: 508, type: 'text/plain', body: Buffer.alloc(0) };

    let next;
    try {
      next = canonicalizeUrl(new URL(result.redirect, current).href);
    } catch {
      next = null;
    }
    if (!next) return { status: 400, type: 'text/plain', body: Buffer.alloc(0) };
    current = next;
  }

  return { status: 508, type: 'text/plain', body: Buffer.alloc(0) };
}

/**
 * Downloads item images once, caches them on disk and serves them to the UI so
 * the CDN's referer rules and rate limits stop mattering.
 */
export function createImageStore({ fetcher = curlFetcher } = {}) {
  const inflight = new Map();
  const cacheEntries = new Map();
  let active = 0;
  let pendingRequests = 0;
  let lastStart = 0;
  let cacheBytes = 0;
  let cacheMutation = Promise.resolve();
  const waiting = [];

  const key = (url) => crypto.createHash('sha256').update(url).digest('hex');
  const metaPath = (k) => path.join(IMG_CACHE_DIR, `${k}.json`);
  const bodyPath = (k) => path.join(IMG_CACHE_DIR, `${k}.bin`);

  async function unlinkIfPresent(file) {
    try {
      await fs.unlink(file);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async function removeFiles(k) {
    await Promise.all([unlinkIfPresent(bodyPath(k)), unlinkIfPresent(metaPath(k))]);
  }

  async function removeEntry(k) {
    const entry = cacheEntries.get(k);
    await removeFiles(k);
    if (entry) {
      cacheEntries.delete(k);
      cacheBytes -= entry.bytes;
    }
  }

  function oldestEntry() {
    let oldest = null;
    for (const pair of cacheEntries) {
      if (!oldest || pair[1].lastAccess < oldest[1].lastAccess) oldest = pair;
    }
    return oldest;
  }

  async function enforceCacheLimits() {
    while (cacheEntries.size > MAX_CACHE_ITEMS || cacheBytes > MAX_CACHE_BYTES) {
      const oldest = oldestEntry();
      if (!oldest) break;
      await removeEntry(oldest[0]);
    }
  }

  async function initializeCache() {
    await fs.mkdir(IMG_CACHE_DIR, { recursive: true });
    const directory = await fs.opendir(IMG_CACHE_DIR);
    for await (const dirent of directory) {
      const match = /^([a-f0-9]{64})\.json$/.exec(dirent.name);
      if (!dirent.isFile() || !match) continue;
      const k = match[1];
      try {
        const [raw, metaStat] = await Promise.all([fs.readFile(metaPath(k), 'utf8'), fs.stat(metaPath(k))]);
        const meta = JSON.parse(raw);
        const status = Number(meta.status) || 502;
        const at = Number(meta.at);
        const maxAge = status === 200 ? MAX_CACHE_AGE_MS : FAILURE_CACHE_MS;
        if (!Number.isFinite(at) || Date.now() - at >= maxAge) {
          await removeFiles(k);
          continue;
        }

        let bodyBytes = 0;
        let type = 'text/plain';
        if (status === 200) {
          type = normalizeImageType(meta.type);
          const bodyStat = await fs.stat(bodyPath(k));
          bodyBytes = bodyStat.size;
          if (!type || bodyBytes <= 0 || bodyBytes > MAX_IMAGE_BYTES) {
            await removeFiles(k);
            continue;
          }
        } else {
          await unlinkIfPresent(bodyPath(k));
        }

        const entry = {
          at,
          bytes: bodyBytes + metaStat.size,
          lastAccess: metaStat.mtimeMs || at,
          status,
          type,
        };
        cacheEntries.set(k, entry);
        cacheBytes += entry.bytes;
        await enforceCacheLimits();
      } catch {
        await removeFiles(k);
      }
    }

    const cleanup = await fs.opendir(IMG_CACHE_DIR);
    for await (const dirent of cleanup) {
      if (!dirent.isFile()) continue;
      const bodyMatch = /^([a-f0-9]{64})\.bin$/.exec(dirent.name);
      const temporary = /^\.[a-f0-9]{64}\..+\.tmp$/.test(dirent.name);
      if ((bodyMatch && !cacheEntries.has(bodyMatch[1])) || temporary) {
        await unlinkIfPresent(path.join(IMG_CACHE_DIR, dirent.name));
      }
    }
  }

  let initializationError = null;
  const ready = initializeCache().catch((err) => {
    initializationError = err;
  });

  function withCacheLock(operation) {
    const current = cacheMutation.then(operation, operation);
    cacheMutation = current.catch(() => {});
    return current;
  }

  async function ensureCacheReady() {
    await ready;
    if (initializationError) throw initializationError;
  }

  async function readDisk(k) {
    await ensureCacheReady();
    return withCacheLock(async () => {
      const entry = cacheEntries.get(k);
      if (!entry) return null;

      const maxAge = entry.status === 200 ? MAX_CACHE_AGE_MS : FAILURE_CACHE_MS;
      if (Date.now() - entry.at >= maxAge) {
        await removeEntry(k);
        return null;
      }

      entry.lastAccess = Date.now();
      await fs.utimes(metaPath(k), new Date(entry.lastAccess), new Date(entry.lastAccess)).catch(() => {});
      if (entry.status !== 200) {
        return { status: entry.status, type: 'text/plain', body: Buffer.alloc(0) };
      }

      try {
        const body = await fs.readFile(bodyPath(k));
        if (!body.length || body.length > MAX_IMAGE_BYTES) {
          await removeEntry(k);
          return null;
        }
        return { status: 200, type: entry.type, body };
      } catch {
        await removeEntry(k);
        return null;
      }
    });
  }

  async function makeRoom(bytes, replacingKey) {
    if (bytes > MAX_CACHE_BYTES) throw new Error('Image cache entry exceeds its total byte limit.');
    if (cacheEntries.has(replacingKey)) await removeEntry(replacingKey);
    while (cacheEntries.size >= MAX_CACHE_ITEMS || cacheBytes + bytes > MAX_CACHE_BYTES) {
      const oldest = oldestEntry();
      if (!oldest) break;
      await removeEntry(oldest[0]);
    }
  }

  async function writeDisk(k, meta, body = null) {
    await ensureCacheReady();
    return withCacheLock(async () => {
      const metadata = JSON.stringify(meta);
      const bodyBytes = body?.length || 0;
      const bytes = Buffer.byteLength(metadata) + bodyBytes;
      await makeRoom(bytes, k);

      try {
        if (body) await fs.writeFile(bodyPath(k), body);
        else await unlinkIfPresent(bodyPath(k));
        await fs.writeFile(metaPath(k), metadata);
      } catch (err) {
        await Promise.allSettled([unlinkIfPresent(bodyPath(k)), unlinkIfPresent(metaPath(k))]);
        throw err;
      }

      cacheEntries.set(k, {
        at: meta.at,
        bytes,
        lastAccess: meta.at,
        status: meta.status,
        type: meta.type || 'text/plain',
      });
      cacheBytes += bytes;
    });
  }

  function start(task) {
    active++;
    void (async () => {
      const now = Date.now();
      const startAt = Math.max(now, lastStart + SPACING_MS);
      lastStart = startAt;
      if (startAt > now) await new Promise((resolve) => setTimeout(resolve, startAt - now));
      try {
        task.resolve(await task.fn());
      } catch (err) {
        task.reject(err);
      } finally {
        active--;
        const next = waiting.shift();
        if (next) start(next);
      }
    })();
  }

  function schedule(fn) {
    if (active >= MAX_CONCURRENT && waiting.length >= MAX_WAITING) return null;
    const promise = new Promise((resolve, reject) => {
      const task = { fn, reject, resolve };
      if (active < MAX_CONCURRENT) start(task);
      else waiting.push(task);
    });
    return promise;
  }

  async function get(input) {
    const url = canonicalizeImageUrl(input);
    if (!url) return { status: 400, type: 'text/plain', body: Buffer.from('not allowed') };
    if (pendingRequests >= MAX_PENDING_REQUESTS) {
      return { status: 503, type: 'text/plain', body: Buffer.from('image proxy busy') };
    }

    pendingRequests++;
    try {
      const k = key(url);
      const cached = await readDisk(k);
      if (cached) return cached;
      if (inflight.has(url)) return inflight.get(url);

      const p = schedule(async () => {
        const result = await fetcher(url, { canonicalizeUrl: canonicalizeImageUrl, maxBytes: MAX_IMAGE_BYTES });
        const at = Date.now();
        if (result.status === 200 && result.body?.length) {
          const body = Buffer.isBuffer(result.body) ? result.body : Buffer.from(result.body);
          if (body.length > MAX_IMAGE_BYTES) {
            await writeDisk(k, { url, status: 413, type: 'text/plain', at });
            return { status: 413, type: 'text/plain', body: Buffer.alloc(0) };
          }
          const type = normalizeImageType(result.type);
          if (!type) {
            await writeDisk(k, { url, status: 415, type: 'text/plain', at });
            return { status: 415, type: 'text/plain', body: Buffer.alloc(0) };
          }
          await writeDisk(k, { url, status: 200, type, at }, body);
          return { status: 200, type, body };
        }

        const status = result.status === 200 ? 502 : Number(result.status) || 502;
        await writeDisk(k, { url, status, type: 'text/plain', at });
        return { status, type: 'text/plain', body: Buffer.alloc(0) };
      });
      if (!p) return { status: 503, type: 'text/plain', body: Buffer.from('image proxy busy') };

      inflight.set(url, p);
      try {
        return await p;
      } finally {
        inflight.delete(url);
      }
    } finally {
      pendingRequests--;
    }
  }

  return { get };
}
