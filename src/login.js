import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { BASE_URL, COOKIE_JAR, LOGIN_PROFILE_DIR, ROOT_DIR, SESSION_FILE, ensurePrivateDirectory, sleep, writePrivateFile } from './config.js';
import { clearSession, loadSessionMeta, writeCookieJar } from './session.js';

const CHANNELS = ['chrome', 'msedge'];
const LOGIN_TIMEOUT_MS = 8 * 60 * 1000;

let activeContext = null;
let activeLoginFinished = null;
let loginGeneration = 0;

// Only ever kills browsers that Playwright itself launched (or ones holding our
// private profile), never the user's own Chrome/Edge windows.
function killStaleBrowsers() {
  if (process.platform !== 'win32') return;
  try {
    const script = path.join(ROOT_DIR, 'scripts', 'kill-stale-browsers.ps1');
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ProfileDir', LOGIN_PROFILE_DIR], { stdio: 'ignore' });
  } catch {
    // best effort
  }
}

async function launchPersistent(onStatus) {
  ensurePrivateDirectory(LOGIN_PROFILE_DIR);
  const options = {
    headless: false,
    viewport: null,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=TranslateUI',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  };
  for (const channel of CHANNELS) {
    try {
      const context = await chromium.launchPersistentContext(LOGIN_PROFILE_DIR, { ...options, channel });
      onStatus?.(`Opened ${channel === 'msedge' ? 'Microsoft Edge' : 'Google Chrome'} window.`, 'info');
      return context;
    } catch {
      // channel not installed
    }
  }
  const context = await chromium.launchPersistentContext(LOGIN_PROFILE_DIR, options);
  onStatus?.('Opened bundled Chromium window.', 'info');
  return context;
}

async function isLoggedInOnPage(page) {
  return page
    .evaluate(() => {
      const hasAccountMenu = !!document.querySelector('button[aria-label="Account menu"]');
      const hasSignIn = !!document.querySelector('a[href^="/item-shop/login"]');
      return hasAccountMenu && !hasSignIn;
    })
    .catch(() => false);
}

/**
 * Opens a real Chrome/Edge window (persistent profile under data/chrome-profile,
 * automation flags stripped so Cloudflare treats it like a normal browser) for the
 * one-time Epic login. Stores the session cookies in data/session.json and a curl
 * cookie jar in data/cookies.txt.
 */
export async function launchLogin({ onStatus } = {}) {
  const generation = ++loginGeneration;
  let context = null;
  let markFinished;
  const finished = new Promise((resolve) => {
    markFinished = resolve;
  });
  activeLoginFinished = finished;

  try {
    killStaleBrowsers();
    const hasSession = !!loadSessionMeta() && fs.existsSync(COOKIE_JAR);
    if (hasSession) onStatus?.('Using the saved session. The window should already be logged in.', 'info');

    context = await launchPersistent(onStatus);
    activeContext = context;
    if (generation !== loginGeneration) return { ok: false };
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-GB', 'en'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      window.chrome = window.chrome || { runtime: {} };
    });
    const page = context.pages()[0] || (await context.newPage());

    onStatus?.('Sign in with your Epic account in the Chrome window. If Cloudflare asks, click the check.', 'info');
    await page.goto(`${BASE_URL}/item-shop`, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    const started = Date.now();
    let lastStatus = 0;
    let userAgent;
    while (Date.now() - started < LOGIN_TIMEOUT_MS) {
      if (generation !== loginGeneration || page.isClosed()) break;
      if (await isLoggedInOnPage(page)) {
        await sleep(2500); // let the auth callback cookies settle
        if (generation !== loginGeneration) break;
        for (let i = 0; i < 3 && !userAgent; i++) {
          userAgent = await page.evaluate(() => navigator.userAgent).catch(() => null);
          if (!userAgent) await sleep(1000);
        }
        const state = await context.storageState();
        if (generation !== loginGeneration) break;
        writePrivateFile(SESSION_FILE, JSON.stringify({ ...state, userAgent, savedAt: Date.now(), manual: false }, null, 2));
        writeCookieJar(state);
        onStatus?.(`Logged in. Saved ${state.cookies.length} cookies.`, 'success');
        return { ok: true };
      }
      if (Date.now() - lastStatus > 60_000) {
        lastStatus = Date.now();
        onStatus?.('Still waiting for you to sign in...', 'info');
      }
      await sleep(1500);
    }
    onStatus?.('The window closed before you signed in.', 'warn');
    return { ok: false };
  } finally {
    await context?.close().catch(() => {});
    if (activeContext === context) activeContext = null;
    markFinished();
    if (activeLoginFinished === finished) activeLoginFinished = null;
  }
}

export async function clearLoginSession() {
  loginGeneration++;
  const finished = activeLoginFinished;
  await activeContext?.close().catch(() => {});
  if (finished) await finished;
  killStaleBrowsers();
  clearSession();
}
