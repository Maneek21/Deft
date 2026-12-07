// Evidence for #720: the person's theme is on the page from the first paint.
//
// Runs on CI only (theme-first-paint-evidence.yml), in Chromium, against a production build of the web app, a real
// API and a disposable database with one made-up person. It writes, into DEFT_EVIDENCE_DIR:
//   NN-name.png        numbered screenshots (the caption bar is hidden for them)
//   videos/*.webm      one continuous recording per journey, with a caption bar naming each step
//   summary.json       every check with pass or fail, the videos, every console error, and the known limits
// and exits non-zero if any check fails.
//
// Four journeys: light and dark, on a desktop and on a phone. Each one is a new browser with nothing stored. It
// opens the sign-in page, signs in, chooses the theme in Settings, reloads the app, and then signs out and opens the
// sign-in page again. On every full page load the script FILES are held back for a few seconds, so what is on
// screen is the server's HTML, the stylesheet and the one inline script in <head>; the "who am I" request is held
// too, so the full-page loader stays on screen. Every frame of each load is recorded and checked.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const base = (process.env.DEFT_WEB_URL || 'http://localhost:4010').replace(/\/$/, '');
const output = process.env.DEFT_EVIDENCE_DIR;
if (!output) throw new Error('DEFT_EVIDENCE_DIR is required');
const fixture = JSON.parse(await readFile(process.env.DEFT_EVIDENCE_FIXTURE_PATH, 'utf8'));

const THEME_KEY = 'deft-theme';
const SLOW_MO = 300;
const HOLD = 1_500;
/** How long script files, and the "who am I" answer, are held back on a full page load. */
const HOLD_SCRIPTS = 4_000;
const HOLD_AUTH = 3_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
const videos = [];
const consoleErrors = [];
let shots = 0;

/** Console errors that are expected, each with its reason. Any other fails the run. */
const CONSOLE_ALLOWED = [
  { pattern: /Failed to load resource: the server responded with a status of 401/, reason: 'A signed-out browser asking who it is; the app answers by showing the sign-in page.' },
];

function luminance(color) {
  const parts = String(color).match(/[\d.]+/g);
  assert(parts && parts.length >= 3, `not a colour: ${color}`);
  assert(!(parts.length >= 4 && Number(parts[3]) === 0), `a transparent colour says nothing about the theme: ${color}`);
  const [r, g, b] = parts.slice(0, 3).map((part) => {
    const channel = Number(part) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** Every light surface token is above 0.7 and every dark one below 0.05 (apps/web/src/app/globals.css). */
const mustBe = (color, theme, what) => assert(theme === 'light' ? luminance(color) > 0.6 : luminance(color) < 0.1, `${what}: background ${color} is not ${theme}`);

/**
 * Before any page script, on every document: a recorder of each distinct frame. A frame is the page's background,
 * the class on <html>, and the background of the full-page loader while it is on the page.
 */
function recordFrames() {
  window.__themeFrames = [];
  const sample = () => {
    if (document.body) {
      const loader = document.querySelector('.skeleton')?.closest('.min-h-screen');
      const frame = [
        getComputedStyle(document.body).backgroundColor,
        document.documentElement.className,
        loader ? getComputedStyle(loader).backgroundColor : '-',
      ].join(' | ');
      if (window.__themeFrames.at(-1) !== frame) window.__themeFrames.push(frame);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

/** What is on the page now. `appRan` is set by the app's own code once it has hydrated (app/providers.tsx). */
function read() {
  const loader = document.querySelector('.skeleton')?.closest('.min-h-screen') ?? null;
  const wordmarks = [...document.querySelectorAll('img[alt="Deft"]')]
    .filter((img) => getComputedStyle(img).display !== 'none' && /wordmark/.test(img.currentSrc || img.src))
    .map((img) => (/on-light/.test(img.currentSrc || img.src) ? 'for a light page' : 'for a dark page'));
  return {
    classes: ['light', 'dark'].filter((name) => document.documentElement.classList.contains(name)),
    page: getComputedStyle(document.body).backgroundColor,
    loader: loader ? getComputedStyle(loader).backgroundColor : null,
    loaderIsReacts: Boolean(loader && Object.keys(loader).some((key) => key.startsWith('__reactFiber'))),
    wordmarks,
    stored: (() => { try { return localStorage.getItem('deft-theme'); } catch { return 'unreadable'; } })(),
    appRan: document.documentElement.hasAttribute('data-deft-browser-features'),
    frames: window.__themeFrames ?? [],
  };
}

function framesAre(frames, theme, what) {
  assert(frames.length > 0, `${what}: no frame was recorded`);
  for (const frame of frames) {
    const [color, classes, loader] = frame.split(' | ');
    mustBe(color, theme, `${what}, frame "${frame}"`);
    if (loader !== '-') mustBe(loader, theme, `${what}, the loader in frame "${frame}"`);
    assert.equal(classes.split(/\s+/).filter((name) => name === 'light' || name === 'dark').join(), theme, `${what}: a frame had the class "${classes}" on <html>`);
  }
  return `${frames.length} distinct frame${frames.length === 1 ? '' : 's'}, all ${theme}`;
}

// ---- The caption bar, hidden for screenshots ------------------------------------------------------------------------
function paintCaption({ text, small }) {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.style.cssText = `position:fixed;left:50%;bottom:${small ? 8 : 14}px;transform:translateX(-50%);z-index:2147483647;max-width:94vw;`
      + `padding:${small ? '6px 10px' : '8px 16px'};border-radius:8px;background:#1f2937;color:#fff;font:600 ${small ? 12 : 15}px system-ui,sans-serif;`
      + 'box-shadow:0 4px 14px rgba(0,0,0,.35);pointer-events:none;text-align:center';
    document.documentElement.appendChild(bar);
  }
  bar.textContent = text;
  bar.style.display = '';
}
async function caption(h, text) {
  h.caption = text;
  await h.page.evaluate(paintCaption, { text, small: h.phone }).catch(() => undefined);
}
async function shot(h, name) {
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${h.name}-${name}.png`;
  await h.page.evaluate(() => { const bar = document.getElementById('evidence-caption'); if (bar) bar.style.display = 'none'; });
  await h.page.screenshot({ path: path.join(output, file) });
  await caption(h, h.caption);
  return file;
}

async function check(h, title, fn) {
  const entry = { id: checks.length + 1, journey: h.name, title, status: 'pass', detail: '', shots: [] };
  checks.push(entry);
  h.entry = entry;
  try {
    entry.detail = (await fn(entry)) ?? '';
    console.log(`[PASS] ${h.name}: ${title}${entry.detail ? ` - ${entry.detail}` : ''}`);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error);
    console.log(`[FAIL] ${h.name}: ${title} - ${entry.error}`);
    await h.page.screenshot({ path: path.join(output, `FAILED-${entry.id}-${h.name}.png`) }).catch(() => undefined);
  }
}

/**
 * A full page load with the script files held back. Returns what was on the page before any of the app's code ran
 * (asserted: the app's own marker is not there yet), after showing it for a moment and taking a screenshot.
 */
async function loadHeld(h, url, text, shotName) {
  h.holdScripts = HOLD_SCRIPTS;
  await h.page.goto(`${base}${url}`, { waitUntil: 'commit' });
  // The page is parsed, and the recorder has seen its first frame.
  await h.page.waitForFunction(() => document.readyState !== 'loading' && (window.__themeFrames?.length ?? 0) > 0, undefined, { timeout: 30_000 });
  const first = await h.page.evaluate(read);
  assert.equal(first.appRan, false, 'the read was taken before any of the app\'s code ran');
  await caption(h, text);
  h.entry.shots.push(await shot(h, shotName));
  const still = await h.page.evaluate(read);
  h.holdScripts = 0;
  return { first, heldThroughScreenshot: still.appRan === false };
}

const hydrated = (h) => h.page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), undefined, { timeout: 60_000 });

async function journey({ name, viewport, phone, theme }) {
  const other = theme === 'light' ? 'dark' : 'light';
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    recordVideo: { dir: path.join(output, 'videos-raw', name), size: phone ? viewport : { width: 1024, height: 640 } },
  });
  const page = await context.newPage();
  const h = { name, context, page, phone, caption: '', holdScripts: 0, holdAuth: 0, entry: null };
  const opened = Date.now();
  await context.addInitScript(recordFrames);
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (h.holdScripts && request.resourceType() === 'script') await sleep(h.holdScripts);
    else if (h.holdAuth && new URL(request.url()).pathname === '/api/auth/me') await sleep(h.holdAuth);
    await route.continue().catch(() => undefined);
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    const allowed = CONSOLE_ALLOWED.find((entry) => entry.pattern.test(text));
    consoleErrors.push({ journey: name, text: text.slice(0, 400), allowed: allowed ? allowed.reason : null });
  });
  page.on('pageerror', (error) => consoleErrors.push({ journey: name, text: `uncaught: ${String(error.message).slice(0, 400)}`, allowed: null }));

  try {
    await check(h, 'a new browser with nothing stored: the sign-in page is dark, the default, before any script file has run', async () => {
      const { first } = await loadHeld(h, '/login', '1. A new browser, nothing stored. JavaScript is held back: dark, the default', 'new-browser-first-paint');
      assert.equal(first.stored, null, 'nothing is stored');
      assert.equal(first.classes.join(), 'dark', 'the class on <html>');
      mustBe(first.page, 'dark', 'the page');
      await sleep(HOLD);
      return `class "${first.classes.join(' ')}", page ${first.page}`;
    });
    await check(h, 'the sign-in form arrives in the same theme, with the wordmark drawn for a dark page', async () => {
      await hydrated(h);
      await page.locator('#login-email').waitFor({ state: 'visible', timeout: 60_000 });
      await caption(h, '2. The sign-in form arrives. Nothing changed colour');
      const now = await page.evaluate(read);
      assert.deepEqual(now.wordmarks, ['for a dark page'], 'the visible wordmark');
      const frames = framesAre(now.frames, 'dark', 'from the first paint to the form');
      await sleep(HOLD);
      h.entry.shots.push(await shot(h, 'sign-in-form'));
      return frames;
    });
    await check(h, 'Asha signs in', async () => {
      await caption(h, '3. Asha signs in');
      await page.locator('#login-email').pressSequentially(fixture.owner.email, { delay: 45 });
      await page.locator('#login-password').pressSequentially(fixture.password, { delay: 45 });
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 60_000 });
      await page.locator('main').first().waitFor({ state: 'visible', timeout: 60_000 });
      await sleep(HOLD);
    });
    await check(h, `in Settings she chooses ${theme}: the page turns ${theme} and the choice is stored`, async () => {
      await page.goto(`${base}/settings`, { waitUntil: 'domcontentloaded' });
      const pills = page.locator('[aria-label="Theme"] button');
      await pills.first().waitFor({ state: 'visible', timeout: 60_000 });
      await pills.first().scrollIntoViewIfNeeded();
      const pill = { light: pills.nth(0), dark: pills.nth(1) };
      // The other theme first, then hers, so the stored value is the one she chose and not the default.
      await caption(h, `4. Settings: ${other} first, then ${theme}`);
      await pill[other].click();
      await page.waitForFunction((name) => document.documentElement.classList.contains(name), other, { timeout: 15_000 });
      await sleep(HOLD);
      await pill[theme].click();
      await page.waitForFunction((name) => document.documentElement.classList.contains(name), theme, { timeout: 15_000 });
      await sleep(600);
      const now = await page.evaluate(read);
      assert.equal(now.stored, theme, 'the stored choice');
      assert.equal(now.classes.join(), theme, 'exactly one theme class on <html>');
      mustBe(now.page, theme, 'the page');
      await caption(h, `4. She chose ${theme}`);
      await sleep(HOLD);
      h.entry.shots.push(await shot(h, `settings-${theme}`));
      return `stored "${now.stored}", class "${now.classes.join(' ')}", page ${now.page}`;
    });
    await check(h, `she reloads the app: it is ${theme} before any script file has run`, async () => {
      h.holdAuth = HOLD_AUTH;
      const { first } = await loadHeld(h, '/dashboard', `5. Reload. JavaScript is held back: already ${theme}`, `reload-first-paint-${theme}`);
      assert.equal(first.classes.join(), theme, 'the class on <html>');
      mustBe(first.page, theme, 'the page');
      if (first.loader) mustBe(first.loader, theme, 'the loader in the server\'s HTML');
      await sleep(HOLD);
      return `class "${first.classes.join(' ')}", page ${first.page}${first.loader ? `, loader ${first.loader}` : ''}`;
    });
    await check(h, `the full-page loader is ${theme} while the app asks who she is`, async () => {
      await hydrated(h);
      await page.waitForFunction(() => {
        const root = document.querySelector('.skeleton')?.closest('.min-h-screen');
        return Boolean(root && Object.keys(root).some((key) => key.startsWith('__reactFiber')));
      }, undefined, { timeout: 30_000 });
      await caption(h, `6. The loader, while the app asks who she is: ${theme}`);
      const now = await page.evaluate(read);
      assert(now.loader && now.loaderIsReacts, 'the loader is on screen, and it is React\'s');
      mustBe(now.loader, theme, 'the loader');
      mustBe(now.page, theme, 'the page behind it');
      h.entry.shots.push(await shot(h, `loader-${theme}`));
      return `loader ${now.loader}`;
    });
    await check(h, `every frame of that reload, from the first paint through the loader to the app, was ${theme}, and the class on <html> never changed`, async () => {
      await page.locator('main').first().waitFor({ state: 'visible', timeout: 60_000 });
      h.holdAuth = 0;
      await caption(h, `7. The app: ${theme} in every frame since the reload`);
      await sleep(HOLD);
      const now = await page.evaluate(read);
      assert.equal(now.stored, theme, 'the stored choice is untouched by the reload');
      assert(now.frames.some((frame) => !frame.endsWith(' | -')), 'the recorded frames include the loader');
      h.entry.shots.push(await shot(h, `app-${theme}`));
      return framesAre(now.frames, theme, 'the reload');
    });
    await check(h, `she reloads once more with nothing held back: at full speed no frame is ${other}`, async () => {
      await page.goto(`${base}/dashboard`, { waitUntil: 'commit' });
      await page.locator('main').first().waitFor({ state: 'visible', timeout: 60_000 });
      await caption(h, `8. The same reload at full speed: no flash of ${other}`);
      await sleep(HOLD);
      const now = await page.evaluate(read);
      h.entry.shots.push(await shot(h, `app-full-speed-${theme}`));
      return framesAre(now.frames, theme, 'the full-speed reload');
    });
    await check(h, `signed out, the sign-in page is ${theme} before any script file has run`, async () => {
      // Signed out by forgetting the session in this browser; the theme is the only thing kept.
      await page.evaluate((key) => {
        const chosen = localStorage.getItem(key);
        localStorage.clear();
        sessionStorage.clear();
        if (chosen !== null) localStorage.setItem(key, chosen);
      }, THEME_KEY);
      const { first } = await loadHeld(h, '/login', `9. Signed out. The sign-in page, JavaScript held back: ${theme}`, `signed-out-first-paint-${theme}`);
      assert.equal(first.stored, theme, 'the stored choice');
      assert.equal(first.classes.join(), theme, 'the class on <html>');
      mustBe(first.page, theme, 'the page');
      await sleep(HOLD);
      return `class "${first.classes.join(' ')}", page ${first.page}`;
    });
    await check(h, `the sign-in form arrives ${theme}, with the wordmark drawn for a ${theme} page, and no frame was the other theme`, async () => {
      await hydrated(h);
      await page.locator('#login-email').waitFor({ state: 'visible', timeout: 60_000 });
      await caption(h, `10. The sign-in form: ${theme}, with the right wordmark`);
      await sleep(HOLD);
      const now = await page.evaluate(read);
      assert.deepEqual(now.wordmarks, [`for a ${theme} page`], 'the visible wordmark');
      h.entry.shots.push(await shot(h, `sign-in-form-${theme}`));
      return framesAre(now.frames, theme, 'from the first paint to the form');
    });
    await check(h, `the sign-in page once more with nothing held back: at full speed no frame is ${other}`, async () => {
      await page.goto(`${base}/login`, { waitUntil: 'commit' });
      await hydrated(h);
      await page.locator('#login-email').waitFor({ state: 'visible', timeout: 60_000 });
      await caption(h, `11. The sign-in page at full speed: no flash of ${other}`);
      await sleep(HOLD);
      const now = await page.evaluate(read);
      assert.deepEqual(now.wordmarks, [`for a ${theme} page`], 'the visible wordmark');
      return framesAre(now.frames, theme, 'the full-speed load');
    });
    // The last state stays on screen; if the journey ran short of the 30 s a recording needs, it stays a little longer.
    h.heldAtEndMs = Math.max(HOLD, 31_000 - (Date.now() - opened));
    await sleep(h.heldAtEndMs);
  } finally {
    const video = page.video();
    await context.close();
    const file = `videos/${name}.webm`;
    const entry = { file, journey: name, lastStateHeldMs: h.heldAtEndMs ?? null };
    videos.push(entry);
    try {
      await mkdir(path.join(output, 'videos'), { recursive: true });
      await rename(await video.path(), path.join(output, file));
      entry.bytes = (await stat(path.join(output, file))).size;
      entry.megabytes = Math.round(entry.bytes / 104857.6) / 10;
      entry.seconds = await videoSeconds(path.join(output, file));
    } catch (error) {
      entry.error = String(error?.message ?? error);
    }
  }
}

/** The length of a recording in seconds, read from the file by decoding it with ffmpeg. */
async function videoSeconds(file) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', file, '-f', 'null', '-'], { maxBuffer: 32 * 1024 * 1024 });
  const last = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].at(-1);
  assert(last, 'ffmpeg reported no time for the recording');
  return Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 10) / 10;
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO });
try {
  const desktop = { width: 1280, height: 800 };
  const phoneSize = { width: 390, height: 844 };
  for (const run of [
    { name: 'desktop-light', viewport: desktop, phone: false, theme: 'light' },
    { name: 'desktop-dark', viewport: desktop, phone: false, theme: 'dark' },
    { name: 'phone-light', viewport: phoneSize, phone: true, theme: 'light' },
    { name: 'phone-dark', viewport: phoneSize, phone: true, theme: 'dark' },
  ]) await journey(run);
} finally {
  await browser.close();
}

const closing = { name: 'run', page: { screenshot: async () => undefined }, entry: null };
await check(closing, 'each journey is one continuous video of 30 to 120 seconds and under 10 MB', async () => {
  assert.equal(videos.length, 4, 'four recordings');
  for (const video of videos) {
    assert(!video.error, `${video.file}: ${video.error}`);
    assert(video.seconds >= 30 && video.seconds <= 120, `${video.file} is ${video.seconds} s`);
    assert(video.bytes < 10 * 1024 * 1024, `${video.file} is ${video.megabytes} MB`);
  }
  return videos.map((video) => `${video.file} ${video.seconds} s ${video.megabytes} MB`).join('; ');
});
await check(closing, 'no console error and no uncaught page error, other than the allowed ones', async () => {
  const refused = consoleErrors.filter((entry) => !entry.allowed);
  assert.equal(refused.length, 0, refused.map((entry) => `${entry.journey}: ${entry.text}`).join(' | '));
  return `${consoleErrors.length} recorded, all on the allow-list`;
});

const failed = checks.filter((entry) => entry.status !== 'pass').length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify({
  title: 'Theme on the first paint (#720)',
  commit: process.env.DEFT_EVIDENCE_HEAD_SHA ?? null,
  featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA ?? null,
  build: 'next build --webpack, served by next start (a production build), with the production page policy headers',
  holds: { scriptFilesMs: HOLD_SCRIPTS, whoAmIMs: HOLD_AUTH, slowMoMs: SLOW_MO, eachStateMs: HOLD },
  totals: { checks: checks.length, passed: checks.length - failed, failed },
  allPassed: failed === 0 && checks.length > 0,
  knownLimits: [
    'A new browser with nothing stored is dark, as before. There is no "follow the system" setting.',
    'The theme is kept per browser (localStorage), not per account.',
    'Signing out is shown by forgetting the session in the browser, not through the menu; the sign-in page that follows is a full page load either way.',
    'The script files and the "who am I" answer are held back on purpose, so the first paint and the loader stay on screen long enough to record. A real slow connection does the same.',
    'Two open tabs do not follow each other\'s theme change until they are loaded again, as before.',
  ],
  checks, videos, consoleErrors,
}, null, 2));
console.log(`\n${checks.length - failed} of ${checks.length} checks passed.`);
if (failed > 0) process.exitCode = 1;
