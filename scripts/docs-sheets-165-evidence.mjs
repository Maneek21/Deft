// Evidence pack for release 165: Docs core + Sheets. CI only (see .github/workflows/docs-sheets-165-evidence.yml).
//
// It drives the real web app in Chromium against a real API and a disposable database, and writes:
//   NN-name.png        numbered full-page screenshots
//   videos/*.webm      one continuous recording per journey, with a caption bar naming each step
//   files/*.csv        the CSV that was imported and the CSV that was exported
//   summary.json       every check with pass or fail
//   failures/*         a screenshot and the page text for each failed check
//
// Two phases, because the switches are read by the API when it starts:
//   on   DEFT_SHEETS_ENABLED=true, live editing on: the journeys, the refusals, phone and dark mode
//   off  DEFT_SHEETS_ENABLED=false and DEFT_DOCUMENTS_LIVE=off: Sheets absent, documents read-only
//
// A failed check does not stop the run: the rest still run, so one push shows everything that is wrong.
// The process exits 1 if any check of its phase failed. Every person and company is made up.
//
// Videos are made to be watched: recorded journeys run in a browser slowed by 300 ms per action, each step
// waits for its final state and holds it for 1.5 s, and a caption bar (hidden for screenshots) names the step.
import { readFile, mkdir, writeFile, stat, rm, appendFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const phase = process.argv[2] === 'off' ? 'off' : 'on';
const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const budgetMs = Number(process.env.DEFT_EVIDENCE_BUDGET_MS ?? (phase === 'on' ? 17 * 60_000 : 5 * 60_000));
const deadline = Date.now() + budgetMs;
const SLOW_MO = 300;
const HOLD_MS = 1_500;
const SHOT_HOLD_MS = 1_200;
const MIN_VIDEO_SECONDS = 30;

await mkdir(path.join(output, 'videos'), { recursive: true });
await mkdir(path.join(output, 'files'), { recursive: true });
await mkdir(path.join(output, 'failures'), { recursive: true });
const summaryPath = path.join(output, 'summary.json');
const statePath = path.join(output, 'state.json');
const httpLog = path.join(output, 'http-4xx-5xx.log');
const readJson = async (file, fallback) => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } };
const state = await readJson(statePath, { shots: 0 });
const prior = await readJson(summaryPath, null);
const checks = prior?.checks ?? [];
const videos = prior?.videos ?? [];
const pageErrors = prior?.pageErrors ?? [];
const consoleErrors = prior?.consoleErrors ?? [];
const notes = prior?.notes ?? [];

// Console errors that are expected here, each with its reason. Anything else fails the run.
const CONSOLE_ALLOWED = [
  {
    pattern: /Failed to load resource: the server responded with a status of (401|403|404|409)\b/,
    reason: 'The browser logs every refused request. The refusals are the point of the access and switch-off checks, and each is asserted there; a 401 is an expired sign-in token being renewed.',
  },
];
function recordConsoleError(context, text, url) {
  const clean = String(text).replace(/\s+/g, ' ').slice(0, 600);
  const known = consoleErrors.find((entry) => entry.phase === phase && entry.context === context && entry.text === clean);
  if (known) { known.count += 1; return; }
  const allowed = CONSOLE_ALLOWED.find((entry) => entry.pattern.test(clean));
  consoleErrors.push({ phase, context, text: clean, page: String(url).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id'), count: 1, allowed: allowed?.reason ?? null });
}

const DRIVE = 'Spring Launch Drive';
const DOC_TITLE = 'Spring launch plan';
const SHEET_TITLE = 'Launch budget';
const IMPORT_TITLE = 'Vendor list';
const VERSION = 'Before the rewrite';
const SHEET_VERSION = 'Before the sort';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const need = (value, what) => { if (!value) throw new Error(`Blocked: ${what}`); return value; };
async function until(read, timeout, message) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await read(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${message} (waited ${Math.round(timeout / 1000)}s; last: ${String(last?.message ?? last).slice(0, 300)})`);
    await sleep(250);
  }
}

async function writeSummary() {
  const failed = checks.filter((check) => check.status === 'fail').length;
  await writeFile(summaryPath, JSON.stringify({
    feature: 'docs-sheets-165',
    // On a pull request GITHUB_SHA is a merge commit; the workflow passes the evidence head and its base (the feature head).
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    switches: {
      on: { DEFT_SHEETS_ENABLED: 'true', DEFT_DOCUMENTS_LIVE: '(unset: live editing on)' },
      off: { DEFT_SHEETS_ENABLED: 'false', DEFT_DOCUMENTS_LIVE: 'off' },
    },
    totals: { checks: checks.length, passed: checks.length - failed, failed },
    allPassed: failed === 0 && checks.length > 0,
    knownLimits: [
      'The agent tools for Docs and Sheets need a model key, so they are not exercised here. No real key is used on CI.',
      'The private drive and its one member are made through the API as setup; everything after that goes through the web app.',
      'Docs has no on/off switch. Its only switch is DEFT_DOCUMENTS_LIVE=off, the emergency switch that makes documents read-only.',
      'A formula that sits inside the rows being sorted moves with its row, as in Excel. Totals belong outside the sorted rows: below a blank row (as here) or in the header row.',
      'With no blank row above it, a total row is one more row of the block and is sorted with it.',
      'While spreadsheets are switched off, a spreadsheet link shows the ordinary "no access" page with its "Request access" button. Pressing it asks for nothing: the API answers 404, stores no request and tells nobody (checked here and in the API tests). The page cannot say "spreadsheets are turned off", because with the switch off the API does not reveal that the link is a spreadsheet.',
      'With spreadsheets switched off, the whole-workspace (owner) export still holds spreadsheets and their cells, so a backup stays complete. A member export leaves spreadsheets out: turn Sheets on, or ask the owner for the workspace export.',
      'While Sheets is off, scans, briefs and agent replies skip spreadsheets; nothing stored is removed.',
      'While Sheets is off, a push notification for an item that names a spreadsheet is not sent, and is not sent later when Sheets is on again. The item itself is kept and shows again.',
      'On a phone, the chevron in a narrow column header of the spreadsheet is clipped (cosmetic).',
    ],
    notes, checks, videos, pageErrors,
    // Console messages of type "error", each with the reason it is allowed, or null (which fails the run).
    consoleErrors,
  }, null, 2));
  await writeFile(statePath, JSON.stringify(state, null, 2));
}

// ---- The caption bar ----------------------------------------------------------------------------------------------
const paintCaption = ({ text, small }) => {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = 'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:2147483647;max-width:92vw;'
      + 'padding:8px 16px;border-radius:10px;background:rgba(17,24,39,.94);color:#fff;pointer-events:none;text-align:center;'
      + 'font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-weight:600;line-height:1.3;box-shadow:0 4px 14px rgba(0,0,0,.35)';
    document.body.appendChild(bar);
  }
  bar.style.fontSize = small ? '12px' : '17px';
  bar.style.visibility = 'visible';
  bar.textContent = text;
};
async function setCaption(handle, text) {
  if (!handle?.video || handle.page.isClosed()) return;
  handle.caption = text;
  await handle.page.evaluate(paintCaption, { text, small: handle.phone }).catch(() => {});
}
const showCaption = (page, visible) => page.evaluate((shown) => {
  const bar = document.getElementById('evidence-caption');
  if (bar) bar.style.visibility = shown ? 'visible' : 'hidden';
}, visible).catch(() => {});

let current = null;
const recordedPages = new WeakSet();
/**
 * A numbered full-page screenshot, attached to the check that is running. The caption bar is hidden for it. In a
 * recorded journey the state is held first, so the video shows what the screenshot shows.
 */
async function shot(page, name) {
  state.shots += 1;
  const file = `${String(state.shots).padStart(2, '0')}-${name}.png`;
  if (recordedPages.has(page)) await sleep(SHOT_HOLD_MS);
  await showCaption(page, false);
  await page.screenshot({ path: path.join(output, file), fullPage: true });
  await showCaption(page, true);
  current?.screenshots.push(file);
  return file;
}

/**
 * One asserted step. It records pass or fail and never throws. `handle` is the context the step is about (its
 * failure screenshot comes from there); `also` lists other recorded contexts that show the same step.
 */
async function check(area, title, handle, run, also = []) {
  const entry = { id: checks.length + 1, phase, area, title, status: 'pass', screenshots: [] };
  const page = handle?.page ?? null;
  current = entry;
  const started = Date.now();
  try {
    if (Date.now() > deadline) throw new Error('Not run: the time budget of this phase was used up');
    for (const shown of [handle, ...also]) {
      if (!shown?.video) continue;
      shown.step += 1;
      await setCaption(shown, `${shown.step}. ${title}`);
    }
    const detail = await run();
    if (typeof detail === 'string' && detail) entry.detail = detail;
    // Hold the step's final state, so a person watching the video can see it.
    if (handle?.video || also.some((shown) => shown?.video)) await sleep(HOLD_MS);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error).slice(0, 1500);
    const stem = path.join(output, 'failures', `${String(entry.id).padStart(2, '0')}-${slug(title)}`);
    try {
      if (page && !page.isClosed()) {
        await page.screenshot({ path: `${stem}.png`, fullPage: true });
        const text = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '[no body text]');
        await writeFile(`${stem}.txt`, `URL: ${page.url()}\nERROR: ${entry.error}\n\n${text.slice(0, 12_000)}`);
      }
    } catch { /* the failure itself is already recorded */ }
  }
  entry.ms = Date.now() - started;
  current = null;
  checks.push(entry);
  await writeSummary();
  console.log(`${entry.status === 'pass' ? 'PASS' : 'FAIL'} [${area}] ${title}${entry.error ? ` :: ${entry.error.split('\n')[0]}` : ''}`);
  return entry.status === 'pass';
}

// Recorded journeys run slowed down, so the video can be followed; everything else runs at full speed.
const slowBrowser = await chromium.launch({ headless: true, slowMo: SLOW_MO });
const fastBrowser = await chromium.launch({ headless: true });
const open = [];

/** A browser context for one person. `theme` is written before any page script runs. */
async function openContext(name, { video = false, phone = false, theme = 'light' } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
  const context = await (video ? slowBrowser : fastBrowser).newContext({
    viewport,
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(video ? { recordVideo: { dir: path.join(output, 'videos-raw', name), size: phone ? viewport : { width: 1080, height: 720 } } } : {}),
    permissions: ['clipboard-read', 'clipboard-write'],
    acceptDownloads: true,
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage unavailable */ } }, theme);
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { name, context, page, video, phone, step: 0, caption: '', openedAt: Date.now() };
  page.on('pageerror', (error) => pageErrors.push({ context: name, phase, message: String(error.message).slice(0, 400) }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const where = message.location()?.url ? ` (${String(message.location().url).split('?')[0].slice(-80)})` : '';
    recordConsoleError(name, `${message.text()}${where}`, page.url());
  });
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const body = await response.text().catch(() => '[response body unavailable]');
    const line = `${phase} ${name} HTTP ${response.status()} ${response.request().method()} ${response.url().split('?')[0]} ${body.slice(0, 200).replace(/\s+/g, ' ')}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) pageErrors.push({ context: name, phase, message: line.trim().slice(0, 400) });
  });
  if (video) {
    recordedPages.add(page);
    // A full page load drops the caption bar; paint it again once the app has taken over the page.
    page.on('domcontentloaded', () => {
      if (!handle.caption) return;
      page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 8_000 })
        .catch(() => {})
        .then(() => page.evaluate(paintCaption, { text: handle.caption, small: handle.phone }))
        .catch(() => {});
    });
  }
  open.push(handle);
  return handle;
}

/** The length of a recording in seconds: read from the file when an ffmpeg can decode it, else the time the context was open. */
async function videoSeconds(file, wallSeconds) {
  const candidates = ['ffmpeg'];
  try {
    const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
    for (const entry of await readdir(cache)) if (entry.startsWith('ffmpeg')) candidates.push(path.join(cache, entry, 'ffmpeg-linux'));
  } catch { /* no Playwright cache here */ }
  for (const binary of candidates) {
    const stderr = await new Promise((resolve) => {
      execFile(binary, ['-hide_banner', '-i', file, '-f', 'null', '-'], { timeout: 90_000 }, (error, _stdout, text) => resolve(error ? '' : String(text)));
    });
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    const last = times[times.length - 1];
    if (last) return { seconds: Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 10) / 10, lengthFrom: 'the file, decoded with ffmpeg' };
  }
  return { seconds: Math.round(wallSeconds * 10) / 10, lengthFrom: 'the time the recorded context was open' };
}

async function closeContext(handle) {
  const index = open.indexOf(handle);
  if (index >= 0) open.splice(index, 1);
  const recording = handle.video ? handle.page.video() : null;
  const wallSeconds = (Date.now() - handle.openedAt) / 1000;
  await handle.context.close().catch(() => {});
  if (!recording) return;
  const file = path.join('videos', `${handle.name}.webm`);
  try {
    await recording.saveAs(path.join(output, file));
    const { size } = await stat(path.join(output, file));
    videos.push({ file, steps: handle.step, bytes: size, megabytes: Math.round(size / 104_857.6) / 10, ...(await videoSeconds(path.join(output, file), wallSeconds)) });
  } catch (error) {
    videos.push({ file, error: String(error?.message ?? error).slice(0, 200) });
  }
}

async function signIn(page, person) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  // The server-rendered form is visible before React attaches its submit handler.
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 150_000 });
}

/** An API call made from the page, as the signed-in person. */
const api = (page, method, pathname, body) => page.evaluate(async ({ apiBase: root, method: verb, pathname: route, body: payload }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(root + route, {
    method: verb,
    headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  let json = null;
  try { json = await response.json(); } catch { /* no JSON body */ }
  return { status: response.status, json };
}, { apiBase, method, pathname, body });

const docBody = (page) => page.locator('[aria-label="Document body"]').first();
const bodyText = async (page) => (await docBody(page).innerText()).replace(/ /g, ' ');
const bodyHas = (page, text, timeout = 25_000) => until(async () => (await bodyText(page)).includes(text), timeout, `the document shows "${text}"`);
const tool = (page, name) => page.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name, exact: true });
const pageText = async (page) => (await page.locator('body').innerText()).replace(/ /g, ' ');
const seen = (page, text) => page.getByText(text).filter({ visible: true }).first();
const REFUSED = /have access to this (document|drive)|Couldn.t load this document|not found|doesn.t exist/i;
const TYPING = { delay: 35 };

/** Opens a document and waits for its text area (a viewer has no title field, so the body is the signal). */
async function openDocument(page, id) {
  await page.goto(`${base}/d/${id}`, { waitUntil: 'domcontentloaded' });
  await docBody(page).waitFor({ state: 'visible', timeout: 150_000 });
}
/** Types a new paragraph right after the paragraph that holds `anchor`. */
async function typeAfter(page, anchor, text) {
  await docBody(page).locator('p', { hasText: anchor }).last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type(text, TYPING);
}

// ---- Sheets helpers -------------------------------------------------------------------------------------------
const cell = (page, row, col) => page.locator(`[data-cell="${row}:${col}"]`).first();
const cellText = async (page, row, col) => (await cell(page, row, col).innerText()).replace(/ /g, ' ').trim();
const cellIs = (page, row, col, expected, timeout = 15_000) => until(async () => {
  const text = await cellText(page, row, col);
  return (expected instanceof RegExp ? expected.test(text) : text === expected) ? text || true : false;
}, timeout, `cell ${'ABCDEFGHIJ'[col]}${row + 1} shows ${expected}`);
/** The data rows as entered, out of order on purpose: a sort by Item moves every one, the first and the last included. */
const SHEET_ROWS = [['Venue', 1200, 'Asha'], ['Catering', 800, 'Rohan'], ['Signage', 150, 'Meera'], ['Photographer', 300, 'Rohan'], ['Flowers', 90, 'Asha']];
const BUFFER = 1.5;
/** A whole number as a cell shows it: 2540, 2,540 or 2540.0. */
const numberShown = (n) => {
  assert(Number.isInteger(n), `numberShown takes a whole number, got ${n}`);
  return new RegExp(`^${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',?')}(\\.0+)?$`);
};
const formulaBar = (page) => page.locator('[data-sheet-formula-input]');
/** Waits until the formula bar holds exactly `text` (spaces aside) for the selected cell. */
const formulaBarIs = (page, text) => until(
  async () => (await formulaBar(page).inputValue()).replace(/\s+/g, '') === text.replace(/\s+/g, ''),
  10_000, `the formula bar shows ${text}`,
);
/** Selects a cell and checks both what it holds (the formula bar) and what it shows. */
async function cellHolds(page, row, col, formula, shown) {
  await cell(page, row, col).click();
  await formulaBarIs(page, formula);
  return cellIs(page, row, col, shown);
}
async function setCell(page, row, col, value) {
  await cell(page, row, col).click();
  const bar = page.locator('[data-sheet-formula-input]');
  await bar.click();
  await bar.fill(value);
  await bar.press('Enter');
}
async function openSheet(page, id) {
  await page.goto(`${base}/d/${id}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('grid', { name: 'Spreadsheet grid' }).waitFor({ state: 'visible', timeout: 150_000 });
}
/** The right panel's History tab, opened from the header. */
async function openHistory(page) {
  const field = page.getByLabel('Name this version');
  if (!(await field.isVisible().catch(() => false))) await page.getByRole('button', { name: 'History', exact: true }).click();
  await field.waitFor({ state: 'visible' });
}
async function nameVersion(page, name) {
  await openHistory(page);
  await page.getByLabel('Name this version').pressSequentially(name, TYPING);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText(`Saved “${name}”.`).waitFor({ state: 'visible', timeout: 30_000 });
}
async function restoreVersion(page, name) {
  await openHistory(page);
  const restore = page.getByRole('button', { name: new RegExp(`^Restore .*${name}`) }).first();
  await until(async () => (await restore.isVisible()) && (await restore.isEnabled()), 60_000, `Restore is offered for "${name}"`);
  await restore.click();
  const confirm = page.locator('[data-restore-confirm]');
  await confirm.waitFor({ state: 'visible' });
  const yes = confirm.getByRole('button', { name: 'Restore', exact: true });
  await until(async () => (await yes.isVisible()) && (await yes.isEnabled()), 45_000, 'the confirmation offers Restore');
  return { confirm, yes };
}

// ---- The access rules: who must not see the document or the spreadsheet -------------------------------------------
const refusedPeople = [
  { key: 'member', person: fixture.member, who: 'a member with no access to the drive (Meera)' },
  { key: 'guest', person: fixture.guest, who: 'a guest (Kabir)' },
  { key: 'outsider', person: fixture.outsider, who: 'someone in another workspace (Lena, Pinewood Studio)' },
];
const refusedHandles = {};
async function refusedOpen(handle, kind, id, title, secret, who, key) {
  const { page } = handle;
  await check('access', `${kind}: refused for ${who}`, handle, async () => {
    need(id, `the ${kind} was created`);
    await page.goto(`${base}/d/${id}`, { waitUntil: 'domcontentloaded' });
    await until(async () => REFUSED.test(await pageText(page)), 150_000, 'the page shows a refusal');
    const text = await pageText(page);
    assert(!text.includes(secret), `the page must not show "${secret}"`);
    assert(!text.includes(title), `the page must not show the title "${title}"`);
    const answer = await api(page, 'GET', `/api/documents/${id}`);
    assert([403, 404].includes(answer.status), `GET /api/documents/:id answered ${answer.status}, expected 403 or 404`);
    await shot(page, `${kind}-refused-${key}`);
    return `the API answered ${answer.status}`;
  });
}
async function refusalChecks() {
  for (const { key, person, who } of refusedPeople) {
    const handle = await openContext(`refused-${key}`);
    refusedHandles[key] = handle;
    const { page } = handle;
    await check('access', `${person.name} signs in`, handle, () => signIn(page, person));
    await refusedOpen(handle, 'document', state.docId, DOC_TITLE, 'Venue walkthrough is on Friday.', who, key);
    await refusedOpen(handle, 'spreadsheet', state.sheetId, SHEET_TITLE, 'Photographer', who, key);
    await check('access', `drive: not listed for ${who}`, handle, async () => {
      need(state.driveId, 'the drive was created');
      await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
      await sleep(1_500);
      assert(!(await pageText(page)).includes(DRIVE), `"${DRIVE}" must not be listed`);
      const answer = await api(page, 'GET', `/api/drives/${state.driveId}`);
      assert([403, 404].includes(answer.status), `GET /api/drives/:id answered ${answer.status}, expected 403 or 404`);
      await shot(page, `drive-list-${key}`);
      return `the API answered ${answer.status}`;
    });
  }
}

// =================================================================================================================
// Phase ON
// =================================================================================================================
async function docsCreateAndFormat() {
  const a = await openContext('docs-1-create-and-format', { video: true });
  const { page } = a;
  await check('setup', 'Asha (owner) signs in', a, () => signIn(page, fixture.owner));
  await check('setup', 'a private drive with one colleague exists (made through the API)', a, async () => {
    const made = await api(page, 'POST', '/api/drives', { name: DRIVE, kind: 'private' });
    assert.equal(made.status, 201, `POST /api/drives answered ${made.status}: ${JSON.stringify(made.json).slice(0, 200)}`);
    state.driveId = made.json.drive.id;
    const added = await api(page, 'POST', `/api/drives/${state.driveId}/members`, { principal_type: 'user', principal_id: fixture.colleague.id, role: 'edit' });
    assert(added.status >= 200 && added.status < 300, `adding Rohan answered ${added.status}: ${JSON.stringify(added.json).slice(0, 200)}`);
  });
  await check('docs', 'the Drive list shows the new drive', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded' });
    await seen(page, DRIVE).waitFor({ state: 'visible', timeout: 150_000 });
    await shot(page, 'drive-list');
  });
  await check('docs', 'an empty drive says it is empty', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'New document', exact: true }).first().waitFor({ state: 'visible', timeout: 150_000 });
    await until(async () => /This drive is empty/.test(await pageText(page)), 20_000, 'the empty state shows');
    await shot(page, 'drive-empty');
  });
  await check('docs', 'create a document in the drive', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.getByRole('button', { name: 'New document', exact: true }).first().click();
    await page.waitForURL(/\/d\/[^/?#]+$/, { timeout: 150_000 });
    state.docId = new URL(page.url()).pathname.split('/').pop();
    await page.getByLabel('Document title').waitFor({ state: 'visible', timeout: 150_000 });
    await page.getByTestId('document-toolbar').waitFor({ state: 'visible', timeout: 60_000 });
    await page.getByLabel('Document title').pressSequentially(DOC_TITLE, TYPING);
    await docBody(page).click();
    // The sidebar's link to the new document takes the title without a reload.
    await page.locator(`a[href$="/d/${state.docId}"]`, { hasText: DOC_TITLE }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await sleep(1_000);
    await shot(page, 'doc-created');
  });
  await check('docs', 'type and format: a heading, bold text and a bullet list', a, async () => {
    need(state.docId, 'the document was created');
    await docBody(page).click();
    await tool(page, 'Heading').click();
    await page.keyboard.type('Run of show', TYPING);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Venue walkthrough is on Friday. ', TYPING);
    await tool(page, 'Bold').click();
    await page.keyboard.type('Budget owner: Asha', TYPING);
    await tool(page, 'Bold').click();
    await page.keyboard.press('Enter');
    await tool(page, 'Bullet list').click();
    await page.keyboard.type('Confirm the caterer', TYPING);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Print the signage', TYPING);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Notes from the team go below.', TYPING);
    const body = docBody(page);
    await until(async () => (await body.locator('h2').first().innerText()).includes('Run of show'), 10_000, 'the heading is an h2');
    assert((await body.locator('strong').first().innerText()).includes('Budget owner: Asha'), 'the bold text is bold');
    assert((await body.locator('ul li').count()) >= 2, 'the bullet list has two items');
    await shot(page, 'doc-typed-and-formatted');
  });
  await closeContext(a);
}

/** Two people, two recorded browser contexts, one document. */
async function docsLiveEditing() {
  const a = await openContext('docs-2-live-editing-asha', { video: true });
  const b = await openContext('docs-2-live-editing-rohan', { video: true });
  const { page } = a;
  await check('docs', 'Asha opens the document again', a, async () => {
    need(state.docId, 'the document was created');
    await signIn(page, fixture.owner);
    await openDocument(page, state.docId);
    await bodyHas(page, 'Notes from the team go below.', 60_000);
    assert.equal(await page.getByLabel('Document title').inputValue(), DOC_TITLE, 'the title was saved');
    await page.getByTestId('document-toolbar').waitFor({ state: 'visible', timeout: 60_000 });
  });
  await check('docs', 'Rohan (colleague with edit on the drive) opens the same document', b, async () => {
    need(state.docId, 'the document was created');
    await signIn(b.page, fixture.colleague);
    await openDocument(b.page, state.docId);
    await bodyHas(b.page, 'Venue walkthrough is on Friday.', 60_000);
    await b.page.getByTestId('document-toolbar').waitFor({ state: 'visible', timeout: 60_000 });
  });
  await check('docs', 'live editing: Rohan types, Asha sees it arrive', a, async () => {
    need(state.docId, 'the document was created');
    await typeAfter(b.page, 'Notes from the team go below.', 'Rohan here: the catering quote arrives Thursday.');
    await bodyHas(page, 'Rohan here: the catering quote arrives Thursday.');
    await shot(page, 'doc-live-asha-sees-rohan');
  }, [b]);
  await check('docs', 'live editing: Asha types, Rohan sees it arrive', b, async () => {
    need(state.docId, 'the document was created');
    await typeAfter(page, 'Notes from the team go below.', 'Asha here: thanks, I will book the tasting.');
    await bodyHas(b.page, 'Asha here: thanks, I will book the tasting.');
    await shot(b.page, 'doc-live-rohan-sees-asha');
  }, [a]);
  await check('docs', 'presence: Asha sees that Rohan is in the document', a, async () => {
    need(state.docId, 'the document was created');
    await page.getByRole('group', { name: 'People here now' }).waitFor({ state: 'visible' });
  });
  await check('docs', 'comment on selected text, with a mention of Rohan', a, async () => {
    need(state.docId, 'the document was created');
    await docBody(page).locator('p', { hasText: 'Venue walkthrough' }).first().dblclick({ position: { x: 30, y: 10 } });
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    const field = page.getByLabel('Add a comment');
    await field.waitFor({ state: 'visible' });
    await field.pressSequentially('@Roh', { delay: 90 });
    await page.locator('button', { hasText: fixture.colleague.name }).first().click();
    await field.pressSequentially(' can you confirm the time?', TYPING);
    await page.locator('section[aria-label="New comment"] button[type="submit"]').click();
    const thread = page.locator('[data-comment-thread]', { hasText: 'can you confirm the time?' }).first();
    await thread.waitFor({ state: 'visible', timeout: 30_000 });
    // The mention chip takes the person's name a moment after the thread appears: wait for it, then read it.
    await thread.getByText(`@${fixture.colleague.name}`).first().waitFor({ state: 'visible', timeout: 30_000 });
    assert((await thread.innerText()).includes(fixture.colleague.name), 'the comment shows the mention of Rohan');
    assert((await docBody(page).locator('[data-comment-id]').count()) >= 1, 'the commented text is highlighted');
    await shot(page, 'doc-comment-with-mention');
  });
  await check('docs', 'Rohan sees the comment in his Comments panel', b, async () => {
    need(state.docId, 'the document was created');
    await b.page.getByRole('button', { name: 'Comments', exact: true }).click();
    await b.page.locator('[data-comment-thread]', { hasText: 'can you confirm the time?' }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(b.page, 'doc-comment-seen-by-rohan');
  });
  await check('docs', 'a live task view: each person sees their own open tasks', a, async () => {
    need(state.docId, 'the document was created');
    await docBody(page).locator('p', { hasText: 'Asha here:' }).last().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/tasks', { delay: 90 });
    const item = page.locator('button', { hasText: 'A live list of tasks' }).first();
    if (await item.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false)) await item.click();
    else await page.keyboard.press('Enter');
    await bodyHas(page, fixture.ownerTask, 30_000);
    assert(!(await bodyText(page)).includes(fixture.colleagueTask), 'Asha does not see Rohan’s task in her view');
    await shot(page, 'doc-task-view-asha');
    await bodyHas(b.page, fixture.colleagueTask, 30_000);
    assert(!(await bodyText(b.page)).includes(fixture.ownerTask), 'Rohan does not see Asha’s task in his view');
    await shot(b.page, 'doc-task-view-rohan');
  }, [b]);
  await check('docs', 'the mention reaches Rohan’s inbox, and he sees it there', b, async () => {
    need(state.docId, 'the document was created');
    const found = await until(async () => {
      const answer = await api(b.page, 'GET', '/api/inbox');
      const text = JSON.stringify(answer.json ?? {});
      return answer.status === 200 && (text.includes(state.docId) || text.includes(DOC_TITLE)) ? text : false;
    }, 30_000, 'GET /api/inbox lists the document mention');
    await b.page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    // The inbox row is a link to the document; the sidebar's link to it has no word about a mention or a comment.
    const row = b.page.locator(`a[href*="${state.docId}"]`).filter({ hasText: /mention|comment|confirm the time/i }).first();
    await row.waitFor({ state: 'visible', timeout: 150_000 });
    await row.scrollIntoViewIfNeeded();
    await row.hover();
    const shown = (await row.innerText()).replace(/\s+/g, ' ').trim().slice(0, 160);
    await shot(b.page, 'doc-mention-in-rohans-inbox');
    return `GET /api/inbox lists the mention (${found.length} bytes of JSON); the Inbox page shows: ${shown}`;
  });
  await closeContext(b);
  await closeContext(a);
}

async function docsHistoryAndShare() {
  const a = await openContext('docs-3-history-restore-share', { video: true });
  const { page } = a;
  await check('docs', 'the document is still there after closing and signing in again', a, async () => {
    need(state.docId, 'the document was created');
    await signIn(page, fixture.owner);
    await openDocument(page, state.docId);
    await bodyHas(page, 'Rohan here: the catering quote arrives Thursday.', 60_000);
    await page.getByTestId('document-toolbar').waitFor({ state: 'visible', timeout: 60_000 });
  });
  await check('docs', 'version history: save a named version', a, async () => {
    need(state.docId, 'the document was created');
    await nameVersion(page, VERSION);
    await shot(page, 'doc-history-named-version');
  });
  await check('docs', 'the changes view shows what was added since that version', a, async () => {
    need(state.docId, 'the document was created');
    await typeAfter(page, 'Notes from the team go below.', 'Scratch line that will be rolled back.');
    await sleep(3_000);
    await openHistory(page);
    const section = page.locator('section[aria-label="Show changes"]');
    await until(async () => {
      if (await section.isVisible()) await section.getByRole('button', { name: 'Hide', exact: true }).click();
      await page.getByRole('button', { name: 'Show changes', exact: true }).first().click();
      await section.waitFor({ state: 'visible' });
      await section.getByRole('button', { name: 'Show changes', exact: true }).click();
      await sleep(3_000);
      return (await section.innerText()).includes('Scratch line that will be rolled back.');
    }, 90_000, 'the comparison lists the added line');
    await shot(page, 'doc-changes-view');
  });
  await check('docs', 'restore the named version: the added line is gone', a, async () => {
    need(state.docId, 'the document was created');
    const { yes } = await restoreVersion(page, VERSION);
    await shot(page, 'doc-restore-confirm');
    await yes.click();
    await page.getByText(/^Restored “/).first().waitFor({ state: 'visible', timeout: 45_000 });
    await until(async () => !(await bodyText(page)).includes('Scratch line that will be rolled back.'), 30_000, 'the restored text shows');
    assert((await bodyText(page)).includes('Venue walkthrough is on Friday.'), 'the earlier text is still there');
    await shot(page, 'doc-restored');
  });
  await check('docs', 'share the document with Meera', a, async () => {
    need(state.docId, 'the document was created');
    await page.getByRole('button', { name: 'Share', exact: true }).first().click();
    const dialog = page.getByRole('dialog').first();
    const picker = dialog.getByRole('combobox');
    await picker.waitFor({ state: 'visible' });
    await picker.pressSequentially('Meera', { delay: 60 });
    await dialog.getByRole('option', { name: /Meera Nair/ }).first().click();
    await dialog.getByRole('button', { name: 'Share', exact: true }).click();
    await dialog.locator('ul[aria-label="Shares"]', { hasText: 'Meera Nair' }).waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'doc-share-dialog');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  });
  await closeContext(a);

  const meera = refusedHandles.member;
  await check('access', 'after the share, Meera can open the document', meera, async () => {
    need(state.docId, 'the document was created');
    need(meera, 'Meera signed in');
    await openDocument(meera.page, state.docId);
    await bodyHas(meera.page, 'Venue walkthrough is on Friday.', 60_000);
    await shot(meera.page, 'doc-shared-meera-can-open');
  });
  await check('access', 'the share gave Meera the document only: the spreadsheet stays refused', meera, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    need(meera, 'Meera signed in');
    await meera.page.goto(`${base}/d/${state.sheetId}`, { waitUntil: 'domcontentloaded' });
    await until(async () => REFUSED.test(await pageText(meera.page)), 150_000, 'the page shows a refusal');
    const answer = await api(meera.page, 'GET', `/api/documents/${state.sheetId}`);
    assert([403, 404].includes(answer.status), `GET /api/documents/:id answered ${answer.status}, expected 403 or 404`);
    await shot(meera.page, 'spreadsheet-still-refused-meera');
    return `the API answered ${answer.status}`;
  });
}

async function sheetsCreateAndFormulas() {
  const a = await openContext('sheets-1-create-values-formulas', { video: true });
  const { page } = a;
  await check('sheets', 'Asha signs in and opens the drive', a, async () => {
    need(state.driveId, 'the drive was created');
    await signIn(page, fixture.owner);
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'New spreadsheet', exact: true }).waitFor({ state: 'visible', timeout: 150_000 });
  });
  await check('sheets', 'create a spreadsheet from the drive', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.getByRole('button', { name: 'New spreadsheet', exact: true }).click();
    await page.waitForURL(/\/d\/[^/?#]+$/, { timeout: 150_000 });
    state.sheetId = new URL(page.url()).pathname.split('/').pop();
    await page.getByRole('grid', { name: 'Spreadsheet grid' }).waitFor({ state: 'visible', timeout: 150_000 });
    await page.getByLabel('Document title').pressSequentially(SHEET_TITLE, TYPING);
    await cell(page, 0, 0).click();
    await page.locator('[data-sheet-formula-input]:not([readonly])').waitFor({ state: 'visible', timeout: 60_000 });
    // The sidebar's link to the new spreadsheet takes the title without a reload.
    await page.locator(`a[href$="/d/${state.sheetId}"]`, { hasText: SHEET_TITLE }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'sheet-created');
  });
  await check('sheets', 'enter values', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const rows = [['Item', 'Cost', 'Owner'], ...SHEET_ROWS.slice(0, 3)];
    for (const [r, row] of rows.entries()) for (const [c, value] of row.entries()) await setCell(page, r, c, String(value));
    await cellIs(page, 0, 0, 'Item');
    await cellIs(page, 1, 0, 'Venue');
    await cellIs(page, 3, 1, /^150(\.0+)?$/);
    await shot(page, 'sheet-values');
  });
  await check('sheets', 'paste two rows from the clipboard', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const tsv = 'Photographer\t300\tRohan\nFlowers\t90\tAsha';
    await cell(page, 4, 0).click();
    let method = 'Ctrl+V with the browser clipboard';
    try {
      await page.evaluate((text) => navigator.clipboard.writeText(text), tsv);
      await page.keyboard.press('Control+V');
      await cellIs(page, 5, 0, 'Flowers', 6_000);
    } catch {
      method = 'a paste event carrying the same text (the CI browser has no system clipboard)';
      await cell(page, 4, 0).click();
      await page.evaluate((text) => {
        const data = new DataTransfer();
        data.setData('text/plain', text);
        document.querySelector('[data-cell="4:0"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }, tsv);
    }
    await cellIs(page, 4, 0, 'Photographer');
    await cellIs(page, 5, 0, 'Flowers');
    await cellIs(page, 5, 1, /^90(\.0+)?$/);
    await shot(page, 'sheet-pasted');
    return `pasted by ${method}`;
  });
  await check('sheets', 'a formula in every row: the cost with a buffer, using a fixed ($) cell', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await setCell(page, 0, 3, 'With buffer');
    await setCell(page, 0, 5, 'Buffer');
    await setCell(page, 0, 6, String(BUFFER));
    for (let r = 1; r <= 5; r += 1) await setCell(page, r, 3, `=B${r + 1}*$G$1`);
    const shown = [];
    for (const [r, row] of SHEET_ROWS.entries()) shown.push(await cellIs(page, r + 1, 3, numberShown(row[1] * BUFFER)));
    await cell(page, 1, 3).click();
    await formulaBarIs(page, '=B2*$G$1');
    await shot(page, 'sheet-row-formulas');
    return `D2 to D6 hold =B2*$G$1 to =B6*$G$1 and show ${shown.join(', ')}`;
  });
  await check('sheets', 'totals below a blank row: SUM and VLOOKUP show the computed results', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    // Row 7 stays empty. The totals sit below it, where a careful person keeps them.
    await setCell(page, 7, 0, 'Total');
    await setCell(page, 7, 1, '=SUM(B2:B6)');
    await setCell(page, 8, 0, 'Signage cost');
    await setCell(page, 8, 1, '=VLOOKUP("Signage",A2:C6,2,FALSE)');
    const total = await cellIs(page, 7, 1, numberShown(2540));
    const lookup = await cellIs(page, 8, 1, numberShown(150));
    await cell(page, 7, 1).click();
    await formulaBarIs(page, '=SUM(B2:B6)');
    await shot(page, 'sheet-totals');
    return `B8 =SUM(B2:B6) shows ${total}; B9 =VLOOKUP("Signage",A2:C6,2,FALSE) shows ${lookup}`;
  });
  await closeContext(a);
}

async function sheetsSortCommentHistory() {
  const a = await openContext('sheets-2-sort-comment-history-csv-search', { video: true });
  const { page } = a;
  await check('sheets', 'the spreadsheet is still there after closing and signing in again', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await signIn(page, fixture.owner);
    await openSheet(page, state.sheetId);
    await cellIs(page, 1, 0, 'Venue', 60_000);
    await cellIs(page, 7, 1, numberShown(2540));
    assert.equal(await page.getByLabel('Document title').inputValue(), SHEET_TITLE, 'the title was saved');
  });
  await check('sheets', 'version history: save a named version', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await nameVersion(page, SHEET_VERSION);
    await shot(page, 'sheet-history-named-version');
  });
  await check('sheets', 'change a value: the total recalculates', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await setCell(page, 2, 1, '950');
    await cellIs(page, 2, 1, numberShown(950));
    const total = await cellIs(page, 7, 1, numberShown(2690));
    const buffered = await cellIs(page, 2, 3, numberShown(950 * BUFFER));
    await shot(page, 'sheet-value-changed');
    return `after changing B3 (Catering) from 800 to 950, B8 =SUM(B2:B6) shows ${total} and D3 =B3*$G$1 shows ${buffered}`;
  });
  await check('sheets', 'before the sort: the formulas that the sort must leave right', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    // The first data row (Venue) and the last (Flowers) both move in an A to Z sort.
    const first = await cellHolds(page, 1, 3, '=B2*$G$1', numberShown(1200 * BUFFER));
    await shot(page, 'sheet-before-sort-first-row-formula');
    const last = await cellHolds(page, 5, 3, '=B6*$G$1', numberShown(90 * BUFFER));
    await shot(page, 'sheet-before-sort-last-row-formula');
    const total = await cellHolds(page, 7, 1, '=SUM(B2:B6)', numberShown(2690));
    await shot(page, 'sheet-before-sort-total-formula');
    return `D2 (Venue, first row) =B2*$G$1 shows ${first}; D6 (Flowers, last row) =B6*$G$1 shows ${last}; B8 (Total, below the blank row 7) =SUM(B2:B6) shows ${total}`;
  });
  await check('sheets', 'a permanent sort (A to Z by Item) works the first time, right after an edit', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    // One more edit, then the sort at once: a person's own fresh edit must not refuse their sort.
    await setCell(page, 5, 2, 'Asha K');
    const menu = page.getByRole('dialog', { name: /^Column.*options$/ });
    await page.getByRole('button', { name: /^Column A( · .+)? menu$/ }).first().click();
    await menu.waitFor({ state: 'visible' });
    await shot(page, 'sheet-column-menu');
    await menu.getByRole('button', { name: /Sort sheet A.Z/ }).click();
    // No second try: a notice that asks to sort again fails this check.
    const end = Date.now() + 20_000;
    for (;;) {
      if ((await cellText(page, 1, 0)) === 'Catering' && (await cellText(page, 5, 0)) === 'Venue') break;
      const notice = (await page.getByRole('alert').first().innerText().catch(() => '')).replace(/\s+/g, ' ').replace(/ ?Dismiss$/, '');
      assert(!/sort/i.test(notice), `the sort was refused on the first try: ${notice}`);
      assert(Date.now() < end, `the rows did not reorder within 20s (row 2 is ${await cellText(page, 1, 0)})`);
      await sleep(250);
    }
    const order = [];
    for (let r = 1; r <= 5; r += 1) order.push(await cellText(page, r, 0));
    assert.deepEqual(order, ['Catering', 'Flowers', 'Photographer', 'Signage', 'Venue'], `rows after the sort: ${order.join(', ')}`);
    assert.equal(await cellText(page, 0, 0), 'Item', 'the header row stays first');
    await cellIs(page, 2, 2, 'Asha K');
    await shot(page, 'sheet-sorted');
    return `rows 2 to 6 after the sort: ${order.join(', ')}; one click, no refusal and no second try; the edit made just before it (C3 "Asha K") is kept`;
  });
  await check('sheets', 'after the sort: every row formula is right for its own row, and the fixed ($) cell is still used', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const sorted = [['Catering', 950], ['Flowers', 90], ['Photographer', 300], ['Signage', 150], ['Venue', 1200]];
    const seenRows = [];
    for (const [index, [item, cost]] of sorted.entries()) {
      const row = index + 1;
      await cellIs(page, row, 1, numberShown(cost));
      const shown = await cellHolds(page, row, 3, `=B${row + 1}*$G$1`, numberShown(cost * BUFFER));
      seenRows.push(`D${row + 1} (${item}) =B${row + 1}*$G$1 shows ${shown}`);
      if (item === 'Flowers') await shot(page, 'sheet-after-sort-last-row-formula');
      if (item === 'Venue') await shot(page, 'sheet-after-sort-first-row-formula');
    }
    assert.equal(await cellText(page, 0, 6), String(BUFFER), 'G1, the fixed cell, is unchanged');
    return seenRows.join('; ');
  });
  await check('sheets', 'after the sort: the blank row and the totals below it are unchanged and in place', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    for (let c = 0; c <= 3; c += 1) assert.equal(await cellText(page, 6, c), '', `row 7 stays empty (${'ABCD'[c]}7)`);
    assert.equal(await cellText(page, 7, 0), 'Total', 'A8 still says Total');
    assert.equal(await cellText(page, 8, 0), 'Signage cost', 'A9 still says Signage cost');
    const lookup = await cellHolds(page, 8, 1, '=VLOOKUP("Signage",A2:C6,2,FALSE)', numberShown(150));
    const total = await cellHolds(page, 7, 1, '=SUM(B2:B6)', numberShown(2690));
    await shot(page, 'sheet-after-sort-total-formula');
    return `row 7 is still empty; B8 still holds =SUM(B2:B6) and shows ${total}; B9 still holds =VLOOKUP("Signage",A2:C6,2,FALSE) and shows ${lookup}`;
  });
  await check('sheets', 'a comment on a cell', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await cell(page, 1, 1).click();
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    const field = page.getByLabel('Add a comment');
    await field.waitFor({ state: 'visible' });
    await field.pressSequentially('Is 950 the final quote from the caterer?', TYPING);
    await page.locator('section[aria-label="New comment"] button[type="submit"]').click();
    await page.locator('[data-comment-thread]', { hasText: 'Is 950 the final quote' }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await page.locator('[data-sheet-comment-badge]').first().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'sheet-cell-comment');
  });
  await check('sheets', 'version history: compare the named version with the sheet now', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await openHistory(page);
    const view = page.getByRole('button', { name: new RegExp(`^View .*${SHEET_VERSION}`) }).first();
    await view.waitFor({ state: 'visible', timeout: 30_000 });
    await view.click();
    await page.getByRole('tablist', { name: 'Compare with current' }).waitFor({ state: 'visible', timeout: 30_000 });
    const panel = page.locator('[role="tabpanel"]').filter({ has: page.getByLabel('Name this version') }).first();
    const listed = await until(async () => {
      const text = (await panel.innerText()).replace(/\s+/g, ' ');
      return /800/.test(text) && /950/.test(text) ? text : false;
    }, 60_000, 'the comparison lists the changed cell (800 then, 950 now)');
    await shot(page, 'sheet-history-compare');
    return `the comparison lists: ${(listed.split('Full text')[1] ?? listed).trim().slice(0, 160)}`;
  });
  await check('sheets', 'restore the named version: the first order and the first value are back', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const { yes } = await restoreVersion(page, SHEET_VERSION);
    await yes.click();
    await page.getByText(/^Restored “/).first().waitFor({ state: 'visible', timeout: 45_000 });
    await cellIs(page, 1, 0, 'Venue', 30_000);
    const order = [];
    for (let r = 1; r <= 5; r += 1) order.push(await cellText(page, r, 0));
    assert.deepEqual(order, SHEET_ROWS.map((row) => row[0]), `rows after the restore: ${order.join(', ')}`);
    await cellIs(page, 2, 1, numberShown(800));
    await cellIs(page, 5, 2, 'Asha');
    const total = await cellHolds(page, 7, 1, '=SUM(B2:B6)', numberShown(2540));
    await shot(page, 'sheet-restored');
    return `rows 2 to 6 are back in the entered order (${order.join(', ')}); B3 is 800 again; B8 =SUM(B2:B6) shows ${total}`;
  });
  await sheetsCsvAndSearch(a);
  await closeContext(a);
}

/** The second half of the same recorded journey: export, search and import. */
async function sheetsCsvAndSearch(a) {
  const { page } = a;
  await check('sheets', 'the restored spreadsheet opens again from its link', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await openSheet(page, state.sheetId);
    await cellIs(page, 1, 0, 'Venue', 60_000);
    await cellIs(page, 2, 1, numberShown(800));
  });
  await check('sheets', 'export CSV downloads the values', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 45_000 }),
      page.getByRole('button', { name: 'Export CSV', exact: true }).click(),
    ]);
    const target = path.join(output, 'files', 'launch-budget-export.csv');
    await download.saveAs(target);
    const csv = await readFile(target, 'utf8');
    for (const word of ['Item', 'Venue', 'Catering', 'Photographer', '1200']) assert(csv.includes(word), `the exported CSV contains "${word}"`);
    await shot(page, 'sheet-exported');
    return `saved as files/launch-budget-export.csv (${csv.length} characters, suggested name ${download.suggestedFilename()})`;
  });
  await check('sheets', 'search finds the spreadsheet by a cell value', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    // The search text of a live document is written at most once a minute.
    await until(async () => {
      const answer = await api(page, 'GET', '/api/search?q=Photographer');
      return answer.status === 200 && JSON.stringify(answer.json?.documents ?? []).includes(state.sheetId);
    }, 150_000, 'GET /api/search?q=Photographer lists the spreadsheet');
    await cell(page, 0, 0).click();
    await page.keyboard.press('Control+k');
    const box = page.getByPlaceholder('Search anything...');
    await box.waitFor({ state: 'visible' });
    await box.pressSequentially('Photographer', TYPING);
    await page.locator('[data-index]', { hasText: SHEET_TITLE }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'sheet-search');
    await page.keyboard.press('Escape');
  });
  await check('sheets', 'import a CSV into a new spreadsheet', a, async () => {
    need(state.driveId, 'the drive was created');
    const source = path.join(output, 'files', 'vendors-import.csv');
    await writeFile(source, 'Vendor,City,Rate\nBlue Lantern Catering,Pune,800\nNorthgate Prints,Mumbai,150\nMarigold Flowers,Nashik,90\n');
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'New spreadsheet', exact: true }).click({ timeout: 150_000 });
    await page.waitForURL(/\/d\/[^/?#]+$/, { timeout: 150_000 });
    state.importSheetId = new URL(page.url()).pathname.split('/').pop();
    const grid = page.getByRole('grid', { name: 'Spreadsheet grid' });
    await grid.waitFor({ state: 'visible', timeout: 150_000 });
    await page.getByLabel('Document title').pressSequentially(IMPORT_TITLE, TYPING);
    await cell(page, 0, 0).click();
    await page.locator('[data-sheet-formula-input]:not([readonly])').waitFor({ state: 'visible', timeout: 60_000 });
    await page.getByRole('button', { name: 'Import CSV', exact: true }).waitFor({ state: 'visible' });
    await page.locator('input[type="file"][accept*="csv"]').setInputFiles(source);
    await until(async () => {
      const text = await grid.innerText();
      return text.includes('Blue Lantern Catering') && text.includes('Marigold Flowers') && text.includes('Vendor');
    }, 45_000, 'the grid shows the imported rows');
    await shot(page, 'sheet-csv-imported');
    return 'imported files/vendors-import.csv (3 rows and a header row)';
  });
  await check('sheets', 'the drive lists the document and both spreadsheets', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    for (const title of [DOC_TITLE, SHEET_TITLE, IMPORT_TITLE]) await seen(page, title).waitFor({ state: 'visible', timeout: 60_000 });
    await shot(page, 'drive-with-doc-and-sheets');
  });
}

async function phoneJourney() {
  const phone = await openContext('phone-390x844', { video: true, phone: true });
  const { page } = phone;
  await check('phone', 'Asha signs in on a phone', phone, () => signIn(page, fixture.owner));
  await check('phone', 'phone 390x844: the list of drives', phone, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded' });
    await seen(page, DRIVE).waitFor({ state: 'visible', timeout: 150_000 });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(wide <= 2, `the page must not scroll sideways (it is ${wide}px wider than the screen)`);
    await shot(page, 'phone-drive-list');
  });
  await check('phone', 'phone 390x844: the drive', phone, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    await seen(page, DOC_TITLE).waitFor({ state: 'visible', timeout: 150_000 });
    await seen(page, SHEET_TITLE).waitFor({ state: 'visible', timeout: 30_000 });
    assert.equal(await page.evaluate(() => window.innerWidth), 390, 'the viewport is 390 wide');
    await shot(page, 'phone-drive');
  });
  await check('phone', 'phone 390x844: the document, and typing into it', phone, async () => {
    need(state.docId, 'the document was created');
    await openDocument(page, state.docId);
    await bodyHas(page, 'Venue walkthrough is on Friday.', 60_000);
    await shot(page, 'phone-document');
    await docBody(page).locator('p', { hasText: 'Notes from the team' }).first().tap();
    await page.keyboard.press('End');
    await page.keyboard.type(' Typed on a phone.', TYPING);
    await bodyHas(page, 'Typed on a phone.');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(wide <= 2, `the page must not scroll sideways (it is ${wide}px wider than the screen)`);
    await shot(page, 'phone-document-typed');
  });
  await check('phone', 'phone 390x844: the comments sheet', phone, async () => {
    need(state.docId, 'the document was created');
    await page.getByRole('button', { name: 'Comments', exact: true }).tap();
    await page.locator('[data-comment-thread]', { hasText: 'can you confirm the time?' }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'phone-document-comments');
  });
  await check('phone', 'phone 390x844: the spreadsheet', phone, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await openSheet(page, state.sheetId);
    await cellIs(page, 1, 0, 'Venue', 60_000);
    await cell(page, 1, 1).tap();
    await formulaBarIs(page, '1200');
    await shot(page, 'phone-spreadsheet');
  });
  await check('phone', 'phone 390x844: tapping a formula cell shows its formula', phone, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await cell(page, 1, 2).tap();
    await formulaBarIs(page, 'Asha');
    // Column D may be off the narrow screen: move there with the arrow key, as the grid scrolls with the selection.
    await page.keyboard.press('ArrowRight');
    await formulaBarIs(page, '=B2*$G$1');
    const shown = await cellIs(page, 1, 3, numberShown(1200 * BUFFER));
    await shot(page, 'phone-spreadsheet-formula');
    return `the formula bar shows =B2*$G$1; the cell shows ${shown}`;
  });
  await closeContext(phone);
}

async function darkMode() {
  const dark = await openContext('dark-mode', { theme: 'dark' });
  await check('dark', 'Asha signs in with the dark theme', dark, () => signIn(dark.page, fixture.owner));
  await check('dark', 'dark mode: the document', dark, async () => {
    need(state.docId, 'the document was created');
    await openDocument(dark.page, state.docId);
    await bodyHas(dark.page, 'Venue walkthrough is on Friday.', 60_000);
    assert(await dark.page.evaluate(() => document.documentElement.classList.contains('dark')), 'the page is in dark mode');
    await shot(dark.page, 'dark-document');
  });
  await check('dark', 'dark mode: the spreadsheet', dark, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await openSheet(dark.page, state.sheetId);
    await cellIs(dark.page, 1, 0, 'Venue', 60_000);
    assert(await dark.page.evaluate(() => document.documentElement.classList.contains('dark')), 'the page is in dark mode');
    await shot(dark.page, 'dark-spreadsheet');
  });
  await closeContext(dark);
}

// =================================================================================================================
// Screens outside Docs whose look the 164 merge changed: the calendar header (New event on --accent-fill, Today and
// the view switcher) and the empty state's button (Tasks with no project), at 1440 and 390, light and dark.
// =================================================================================================================

/** The page's --accent-fill as the browser resolves it, for comparing with an element's background. */
const accentFill = (page) => page.evaluate(() => {
  const probe = document.createElement('div');
  probe.style.background = 'var(--accent-fill)';
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return value;
});

/** The contrast ratio of an element's text colour on its own background (both opaque). */
const ownContrast = (locator) => locator.evaluate((element) => {
  const rgb = (value) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const lum = ([r, g, b]) => {
    const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const style = getComputedStyle(element);
  const [hi, lo] = [lum(rgb(style.color)), lum(rgb(style.backgroundColor))].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
});

async function changedLookScreens() {
  for (const theme of ['light', 'dark']) {
    for (const phone of [false, true]) {
      const size = phone ? '390' : '1440';
      const who = await openContext(`changed-look-${theme}-${size}`, { phone, theme });
      const { page } = who;
      await check('changed-look', `${theme} ${size}: Asha signs in`, who, () => signIn(page, fixture.owner));
      await check('changed-look', `${theme} ${size}: the calendar header (New event, Today, the view switcher)`, who, async () => {
        await page.goto(`${base}/calendar`, { waitUntil: 'domcontentloaded' });
        const group = page.getByRole('group', { name: 'Calendar view' });
        await group.waitFor({ state: 'visible', timeout: 150_000 });
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), theme === 'dark', `the page is in the ${theme} theme`);
        const create = page.getByRole('button', { name: phone ? 'New' : 'New event', exact: true }).first();
        await create.waitFor({ state: 'visible', timeout: 30_000 });
        const fill = await create.evaluate((element) => getComputedStyle(element).backgroundColor);
        assert.equal(fill, await accentFill(page), 'New event sits on --accent-fill');
        const ratio = await ownContrast(create);
        assert(ratio >= 4.5, `white on New event is ${ratio}:1`);
        await page.getByRole('button', { name: 'Today', exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await group.locator('button[aria-pressed="true"]').count(), 1, 'one view is chosen');
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert(wide <= 2, `the page must not scroll sideways (it is ${wide}px wider than the screen)`);
        await shot(page, `changed-look-calendar-header-${theme}-${size}`);
        return `New event on --accent-fill (${fill}), white on it ${ratio}:1`;
      });
      await closeContext(who);
      // Lena owns a workspace with no project, so Tasks shows the empty state and its button.
      const lena = await openContext(`changed-look-empty-${theme}-${size}`, { phone, theme });
      await check('changed-look', `${theme} ${size}: the empty state's button (Tasks, no project yet)`, lena, async () => {
        await signIn(lena.page, fixture.outsider);
        await lena.page.goto(`${base}/tasks`, { waitUntil: 'domcontentloaded' });
        await seen(lena.page, 'Create a project to start tracking work').waitFor({ state: 'visible', timeout: 150_000 });
        const button = lena.page.getByRole('button', { name: 'Create project', exact: true }).last();
        await button.waitFor({ state: 'visible', timeout: 30_000 });
        const fill = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
        assert.equal(fill, await accentFill(lena.page), 'the button sits on --accent-fill');
        const ratio = await ownContrast(button);
        assert(ratio >= 4.5, `white on the button is ${ratio}:1`);
        await shot(lena.page, `changed-look-empty-state-${theme}-${size}`);
        return `Create project on --accent-fill (${fill}), white on it ${ratio}:1`;
      });
      await closeContext(lena);
    }
  }
}

// =================================================================================================================
// Phase OFF: the API was restarted with DEFT_SHEETS_ENABLED=false and DEFT_DOCUMENTS_LIVE=off
// =================================================================================================================
async function switchesOff() {
  const a = await openContext('switches-off', { video: true });
  const { page } = a;
  await check('switch-off', 'Asha signs in; the API now runs with both switches off', a, () => signIn(page, fixture.owner));
  await check('switch-off', 'Sheets off: the API says so', a, async () => {
    const answer = await api(page, 'GET', '/api/documents/capabilities');
    assert.equal(answer.status, 200);
    assert.equal(answer.json?.sheets_enabled, false, `capabilities: ${JSON.stringify(answer.json)}`);
    return 'GET /api/documents/capabilities answers sheets_enabled: false';
  });
  await check('switch-off', 'Sheets off: the drive has no "New spreadsheet" and lists no spreadsheet', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive/${state.driveId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'New document', exact: true }).first().waitFor({ state: 'visible', timeout: 150_000 });
    await seen(page, DOC_TITLE).waitFor({ state: 'visible', timeout: 60_000 });
    await sleep(1_500);
    assert.equal(await page.getByRole('button', { name: 'New spreadsheet', exact: true }).count(), 0, '"New spreadsheet" must be absent');
    const text = await pageText(page);
    assert(!text.includes(SHEET_TITLE), `"${SHEET_TITLE}" must not be listed`);
    assert(!text.includes(IMPORT_TITLE), `"${IMPORT_TITLE}" must not be listed`);
    await shot(page, 'off-drive-without-sheets');
  });
  await check('switch-off', 'Sheets off: an existing spreadsheet does not open', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    await page.goto(`${base}/d/${state.sheetId}`, { waitUntil: 'domcontentloaded' });
    await until(async () => REFUSED.test(await pageText(page)), 150_000, 'the page shows a refusal');
    assert.equal(await page.getByRole('grid', { name: 'Spreadsheet grid' }).count(), 0, 'no grid is shown');
    const answers = [];
    for (const route of [`/api/documents/${state.sheetId}`, `/api/documents/${state.sheetId}/sheet`, `/api/documents/${state.sheetId}/sheet/export.csv`]) {
      const answer = await api(page, 'GET', route);
      assert.equal(answer.status, 404, `GET ${route} answered ${answer.status}, expected 404`);
      answers.push(`${route.replace(state.sheetId, ':id')} 404`);
    }
    await shot(page, 'off-spreadsheet-refused');
    return answers.join('; ');
  });
  await check('switch-off', 'Sheets off: "Request access" on that page asks for nothing', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    // The page is the refusal of the check above. Its button is pressed as a person would press it.
    const button = page.getByRole('button', { name: 'Request access', exact: true });
    let pressed = 'the page offers no "Request access" button';
    if (await button.isVisible().catch(() => false)) {
      await button.click();
      await sleep(2_000);
      assert.equal(await page.getByRole('button', { name: 'Request sent', exact: true }).count(), 0, 'the page must not say "Request sent"');
      pressed = 'the button was pressed and the page does not say "Request sent"';
      await shot(page, 'off-spreadsheet-request-access-pressed');
    }
    const answers = [];
    for (const [method, body] of [['POST', { role: 'view' }], ['POST', { role: 'edit' }], ['GET', undefined]]) {
      const answer = await api(page, method, `/api/documents/${state.sheetId}/access-requests`, body);
      assert.equal(answer.status, 404, `${method} access-requests answered ${answer.status}, expected 404`);
      answers.push(`${method} /api/documents/:id/access-requests${body ? ` (${body.role})` : ''} 404`);
    }
    const inbox = await api(page, 'GET', '/api/inbox');
    assert.equal(inbox.status, 200);
    assert(!JSON.stringify(inbox.json ?? {}).includes(state.sheetId), 'the Inbox names the spreadsheet nowhere');
    return `${pressed}; ${answers.join('; ')}; the Inbox names the spreadsheet nowhere`;
  });
  await check('switch-off', 'Sheets off: search does not list the spreadsheets', a, async () => {
    need(state.sheetId, 'the spreadsheet was created');
    const answer = await api(page, 'GET', '/api/search?q=Photographer');
    assert.equal(answer.status, 200);
    assert(!JSON.stringify(answer.json?.documents ?? []).includes(state.sheetId), 'the spreadsheet must not be in the search answer');
    await page.keyboard.press('Control+k');
    const box = page.getByPlaceholder('Search anything...');
    await box.waitFor({ state: 'visible' });
    await box.pressSequentially('Photographer', TYPING);
    await sleep(2_500);
    const listed = await page.locator('[data-index]', { hasText: SHEET_TITLE }).count();
    await shot(page, 'off-search');
    await page.keyboard.press('Escape');
    // The search box also lists the Knowledge notes group (`privateNotes`) of the same answer.
    const notesGroup = JSON.stringify(answer.json?.privateNotes ?? []).includes(state.sheetId);
    assert.equal(listed, 0, `the search box must not list the spreadsheet${notesGroup ? ' (GET /api/search lists it in its privateNotes group)' : ''}`);
    assert(!notesGroup, 'the spreadsheet must not be in the privateNotes group of the search answer');
  });
  await check('switch-off', 'Live editing off: the document opens as a read-only copy with its text', a, async () => {
    need(state.docId, 'the document was created');
    await openDocument(page, state.docId);
    await page.getByText('Live editing is off. This is a read-only copy.').first().waitFor({ state: 'visible', timeout: 60_000 });
    await bodyHas(page, 'Venue walkthrough is on Friday.', 60_000);
    assert((await pageText(page)).includes(DOC_TITLE), 'the title shows');
    assert.equal(await page.getByTestId('document-toolbar').count(), 0, 'the formatting toolbar is absent');
    assert.equal(await docBody(page).getAttribute('aria-readonly'), 'true', 'the body is read-only');
    await shot(page, 'off-document-read-only');
  });
  await check('switch-off', 'Live editing off: typing changes nothing', a, async () => {
    need(state.docId, 'the document was created');
    const before = await bodyText(page);
    await docBody(page).locator('p', { hasText: 'Venue walkthrough' }).first().click();
    await page.keyboard.type('This must not appear.', TYPING);
    await sleep(1_000);
    assert.equal(await bodyText(page), before, 'the text is unchanged');
    await shot(page, 'off-document-typing-ignored');
  });
  await check('switch-off', 'both switches off: the list of drives still works', a, async () => {
    need(state.driveId, 'the drive was created');
    await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded' });
    await seen(page, DRIVE).waitFor({ state: 'visible', timeout: 150_000 });
    await shot(page, 'off-drive-list');
  });
  await closeContext(a);
}

try {
  if (phase === 'on') {
    await docsCreateAndFormat();
    await docsLiveEditing();
    await sheetsCreateAndFormulas();
    await refusalChecks();
    await docsHistoryAndShare();
    await sheetsSortCommentHistory();
    for (const handle of Object.values(refusedHandles)) await closeContext(handle);
    await phoneJourney();
    await darkMode();
    await changedLookScreens();
  } else {
    await switchesOff();
  }
} catch (error) {
  // Anything thrown outside a check (a context that would not open, say) is a failed check too.
  await check('run', `the ${phase} phase ran to its end`, null, () => { throw error; });
} finally {
  for (const handle of [...open]) await closeContext(handle);
  await slowBrowser.close().catch(() => {});
  await fastBrowser.close().catch(() => {});
  await rm(path.join(output, 'videos-raw'), { recursive: true, force: true }).catch(() => {});
}

await check('run', `videos of the ${phase} phase: each is at least ${MIN_VIDEO_SECONDS} s long and under 10 MB`, null, async () => {
  const mine = videos.filter((video) => !video.checked);
  for (const video of mine) video.checked = phase;
  assert(mine.length > 0, 'no video was recorded');
  const wrong = [];
  for (const video of mine) {
    if (video.error) wrong.push(`${video.file} was not saved: ${video.error}`);
    else if (!(video.bytes > 0 && video.bytes < 10 * 1024 * 1024)) wrong.push(`${video.file} is ${video.megabytes} MB`);
    else if (!(video.seconds >= MIN_VIDEO_SECONDS)) wrong.push(`${video.file} is only ${video.seconds} s long`);
  }
  assert.equal(wrong.length, 0, wrong.join('; '));
  return mine.map((video) => `${video.file} ${video.seconds} s, ${video.megabytes} MB, ${video.steps} steps`).join('; ');
});
await check('run', `no page error and no 5xx answer in the ${phase} phase`, null, async () => {
  const mine = pageErrors.filter((entry) => entry.phase === phase);
  assert.equal(mine.length, 0, mine.slice(0, 5).map((entry) => `${entry.context}: ${entry.message}`).join(' | '));
});
await check('run', `no console error in the ${phase} phase, other than the allowed ones`, null, async () => {
  const mine = consoleErrors.filter((entry) => entry.phase === phase);
  const unknown = mine.filter((entry) => !entry.allowed);
  assert.equal(unknown.length, 0, unknown.slice(0, 6).map((entry) => `${entry.context} on ${entry.page}: ${entry.text.slice(0, 260)} (x${entry.count})`).join(' | '));
  const allowed = mine.reduce((sum, entry) => sum + entry.count, 0);
  return `${allowed} console error${allowed === 1 ? '' : 's'}, all of an allowed kind (the reasons are in summary.json, consoleErrors)`;
});
// Let the collab server store the last edits before the API is stopped for the off phase.
if (phase === 'on') await sleep(8_000);
await writeSummary();
const failed = checks.filter((entry) => entry.phase === phase && entry.status === 'fail');
console.log(`${phase} phase: ${checks.filter((entry) => entry.phase === phase).length} checks, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
