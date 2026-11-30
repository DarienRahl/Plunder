import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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
export const BROWSER_PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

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

function enforcePrivateMode(file, expectedMode, kind, { missingOk = false } = {}) {
  if (process.platform === 'win32') return;

  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (missingOk && err.code === 'ENOENT') return;
    throw err;
  }

  const expectedType = kind === 'directory' ? stat.isDirectory() : stat.isFile();
  if (!expectedType) throw new Error(`Refusing to use ${file}: expected a ${kind}.`);
  if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
    throw new Error(`Refusing to use ${file}: it is not owned by the current user.`);
  }

  fs.chmodSync(file, expectedMode);
  const repaired = fs.statSync(file);
  if ((repaired.mode & 0o777) !== expectedMode) {
    throw new Error(`Could not secure ${file} for the current user.`);
  }
}

export function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  enforcePrivateMode(directory, PRIVATE_DIRECTORY_MODE, 'directory');
  return directory;
}

export function ensurePrivateFile(file) {
  enforcePrivateMode(file, PRIVATE_FILE_MODE, 'file', { missingOk: true });
  return file;
}

export function ensureDataDir() {
  ensurePrivateDirectory(DATA_DIR);
  ensurePrivateFile(SESSION_FILE);
  ensurePrivateFile(COOKIE_JAR);
  if (fs.existsSync(BROWSER_PROFILE_DIR)) ensurePrivateDirectory(BROWSER_PROFILE_DIR);
}

export function writePrivateFile(file, value) {
  // Repair legacy files before opening them so new secrets are never written
  // while group/other read permissions are still present.
  ensurePrivateFile(file);
  if (process.platform === 'win32') {
    fs.writeFileSync(file, value, { mode: PRIVATE_FILE_MODE });
  } else {
    // Replacing the inode also prevents a descriptor opened before the repair
    // from observing newly written credential material.
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmp, value, { flag: 'wx', mode: PRIVATE_FILE_MODE });
      ensurePrivateFile(tmp);
      fs.renameSync(tmp, file);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }
  ensurePrivateFile(file);
  return file;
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
  writePrivateFile(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
  ensurePrivateFile(file);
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
