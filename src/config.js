import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, '..');
// Packaged apps cannot write next to their source, so Electron points this at
// its userData folder before the server modules load. Web mode keeps ./data.
export const DATA_DIR = process.env.PLUNDER_DATA_DIR || path.join(ROOT_DIR, 'data');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export const SESSION_FILE = path.join(DATA_DIR, 'session.json');
export const COOKIE_JAR = path.join(DATA_DIR, 'cookies.txt');
export const LOGIN_PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const IMG_CACHE_DIR = path.join(DATA_DIR, 'img-cache');

export const BASE_URL = 'https://www.fortnite.com';
export const SHOP_HOST = 'www.fortnite.com';
export const PORT = Number(process.env.PORT) || 4173;

export const DEFAULT_SETTINGS = {
  auto: false,
  intervalMinutes: 360,
  minDelayMs: 3000,
  maxDelayMs: 7000,
  privacy: 'real', // 'real' | 'blur' | 'pirate'
  alias: null,
};

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureDataDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

// The Item Shop rotates daily at 00:00 UTC.
export function nextShopReset(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
}

export function currentShopPeriodStart(now = Date.now()) {
  return nextShopReset(now) - 24 * 60 * 60 * 1000;
}
