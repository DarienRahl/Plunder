import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IMG_CACHE_DIR, readJson, SESSION_FILE } from './config.js';

const ALLOWED_HOSTS = /(^|\.)(ucs-images\.fortnite\.com|fortnite\.com|epicgames\.com|unrealengine\.com)$/;
const MAX_CONCURRENT = 3;
const SPACING_MS = 250;

export function isAllowedImageUrl(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:') return false;
    const bare = hostname.replace(/^\./, '');
    return ALLOWED_HOSTS.test(bare);
  } catch {
    return false;
  }
}

function curlFetcher(url) {
  const ua = readJson(SESSION_FILE, {})?.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  return new Promise((resolve, reject) => {
    const child = spawn(
      'curl',
      ['-sS', '-L', '--max-time', '45', '-H', `User-Agent: ${ua}`, '-H', 'Referer: https://www.fortnite.com/item-shop', '-w', '\n__CT__%{content_type}\n__STATUS__%{http_code}', url],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    const chunks = [];
    let err = '';
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`curl ${code}: ${err.trim()}`));
      const buf = Buffer.concat(chunks);
      const marker = buf.lastIndexOf('\n__CT__');
      if (marker === -1) return reject(new Error('Unexpected curl output'));
      const tail = buf.slice(marker).toString('utf8');
      const status = Number((tail.match(/__STATUS__(\d+)/) || [])[1] || 0);
      const type = (tail.match(/__CT__([^\n]*)/) || [])[1] || '';
      resolve({ status, type, body: buf.subarray(0, marker) });
    });
  });
}

/**
 * Downloads item images once, caches them on disk and serves them to the UI so
 * the CDN's referer rules and rate limits stop mattering.
 */
export function createImageStore({ fetcher = curlFetcher } = {}) {
  fs.mkdirSync(IMG_CACHE_DIR, { recursive: true });
  const inflight = new Map();
  let active = 0;
  let lastStart = 0;
  const waiting = [];

  const key = (url) => crypto.createHash('sha256').update(url).digest('hex');
  const metaPath = (k) => path.join(IMG_CACHE_DIR, `${k}.json`);
  const bodyPath = (k) => path.join(IMG_CACHE_DIR, `${k}.bin`);

  function readDisk(k) {
    try {
      const meta = readJson(metaPath(k), null);
      if (!meta) return null;
      if (meta.status !== 200) {
        // Remember failures for 10 minutes so a broken URL is not refetched on every render.
        return Date.now() - (meta.at || 0) < 10 * 60_000 ? { status: meta.status || 502, type: 'text/plain', body: Buffer.from('') } : null;
      }
      const body = fs.readFileSync(bodyPath(k));
      if (!body.length) return null;
      return { status: 200, type: meta.type, body };
    } catch {
      return null;
    }
  }

  function schedule(fn) {
    return new Promise((resolve, reject) => {
      const run = async () => {
        const wait = Math.max(0, lastStart + SPACING_MS - Date.now());
        if (wait) await new Promise((r) => setTimeout(r, wait));
        lastStart = Date.now();
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        } finally {
          active--;
          if (waiting.length) waiting.shift()();
        }
      };
      if (active < MAX_CONCURRENT) {
        active++;
        run();
      } else {
        waiting.push(run);
      }
    });
  }

  async function get(url) {
    if (!isAllowedImageUrl(url)) return { status: 400, type: 'text/plain', body: Buffer.from('not allowed') };
    const k = key(url);
    const cached = readDisk(k);
    if (cached) return cached;
    if (inflight.has(url)) return inflight.get(url);

    const p = schedule(async () => {
      const result = await fetcher(url);
      if (result.status === 200 && result.body?.length) {
        fs.writeFileSync(bodyPath(k), result.body);
        fs.writeFileSync(metaPath(k), JSON.stringify({ url, status: 200, type: result.type, at: Date.now() }));
        return { status: 200, type: result.type, body: result.body };
      }
      fs.writeFileSync(metaPath(k), JSON.stringify({ url, status: result.status || 502, type: result.type, at: Date.now() }));
      return { status: result.status || 502, type: result.type || 'text/plain', body: Buffer.from('') };
    });
    inflight.set(url, p);
    try {
      return await p;
    } finally {
      inflight.delete(url);
    }
  }

  return { get };
}
