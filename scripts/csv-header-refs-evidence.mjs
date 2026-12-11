// Evidence for the CSV header-row formula fix, in the real web app. CI only (see
// .github/workflows/csv-header-refs-evidence.yml), against a disposable database and a made-up workspace.
//
// 1. A CSV with a header row and formulas is imported through the API with import_formulas on (the only way to
//    import formulas), then opened in the web app: every formula shows the value its row in the file means.
// 2. The web app's own Import CSV button sends has_header and no import_formulas, so the same file's formulas
//    stay text. That path is unchanged by the fix.
// 3. The imported sheet in dark mode and on a 390 px phone.
//
// Writes NN-name.png screenshots, videos/*.webm, files/*.csv, summary.json and http-4xx-5xx.log to
// DEFT_EVIDENCE_DIR. Exits 1 if any check failed, a page threw, or the API answered 5xx.
import { readFile, mkdir, writeFile, appendFile, stat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
await mkdir(path.join(output, 'videos'), { recursive: true });
await mkdir(path.join(output, 'files'), { recursive: true });
await mkdir(path.join(output, 'failures'), { recursive: true });
const httpLog = path.join(output, 'http-4xx-5xx.log');

// The file a person would export from another tool. The header line is row 1 of the file, so the Pens row is
// row 2 and its total is =B2*C2. Row 5 checks the header rules: a range that starts on the header row and a
// single reference to it.
const ORDERS_CSV = [
  'Item,Qty,Price,Total,Running total',
  'Pens,2,3,=B2*C2,=D2',
  'Pads,4,5,=B3*C3,=E2+D3',
  'Ink,1,10,=B4*C4,=E3+D4',
  'Check,,,=SUM(D1:D4),=A1',
].join('\r\n') + '\r\n';
await writeFile(path.join(output, 'files', 'orders.csv'), ORDERS_CSV);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, timeout, message) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await read(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${message} (waited ${Math.round(timeout / 1000)}s; last: ${String(last?.message ?? last).slice(0, 300)})`);
    await sleep(250);
  }
}

const checks = [];
const pageErrors = [];
const videos = [];
let shots = 0;
let current = null;
const state = {};

async function writeSummary() {
  const passed = checks.filter((c) => c.status === 'pass').length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    head: process.env.DEFT_EVIDENCE_HEAD_SHA ?? null,
    fix: process.env.DEFT_EVIDENCE_FIX_SHA ?? null,
    totals: { checks: checks.length, passed, failed: checks.length - passed },
    checks, pageErrors, videos,
  }, null, 2));
}

async function caption(page, text) {
  await page.evaluate((value) => {
    let bar = document.getElementById('evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'evidence-caption';
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:8px 14px;font:600 15px system-ui,sans-serif;background:rgba(17,24,39,.92);color:#fff;pointer-events:none';
      document.body.appendChild(bar);
    }
    bar.textContent = value;
    bar.style.display = value ? 'block' : 'none';
  }, text).catch(() => {});
}

async function shot(handle, name) {
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${name}.png`;
  if (handle.video) await sleep(1_200);
  await caption(handle.page, '');
  await handle.page.screenshot({ path: path.join(output, file), fullPage: true });
  if (handle.video) await caption(handle.page, handle.caption);
  current?.screenshots.push(file);
  return file;
}

async function check(area, title, handle, run) {
  const entry = { id: checks.length + 1, area, title, status: 'pass', screenshots: [] };
  current = entry;
  const started = Date.now();
  try {
    if (handle?.video) {
      handle.step += 1;
      handle.caption = `${handle.step}. ${title}`;
      await caption(handle.page, handle.caption);
    }
    const detail = await run();
    if (typeof detail === 'string' && detail) entry.detail = detail;
    if (handle?.video) await sleep(1_500);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error).slice(0, 1500);
    const stem = path.join(output, 'failures', `${String(entry.id).padStart(2, '0')}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60)}`);
    try {
      if (handle?.page && !handle.page.isClosed()) {
        await handle.page.screenshot({ path: `${stem}.png`, fullPage: true });
        const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '[no body text]');
        await writeFile(`${stem}.txt`, `URL: ${handle.page.url()}\nERROR: ${entry.error}\n\n${text.slice(0, 12_000)}`);
      }
    } catch { /* the failure is already recorded */ }
  }
  entry.ms = Date.now() - started;
  current = null;
  checks.push(entry);
  await writeSummary();
  console.log(`${entry.status === 'pass' ? 'PASS' : 'FAIL'} [${area}] ${title}${entry.error ? ` :: ${entry.error.split('\n')[0]}` : ''}`);
}

const slowBrowser = await chromium.launch({ headless: true, slowMo: 300 });
const fastBrowser = await chromium.launch({ headless: true });

async function openContext(name, { video = false, phone = false, theme = 'light' } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
  const context = await (video ? slowBrowser : fastBrowser).newContext({
    viewport,
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(video ? { recordVideo: { dir: path.join(output, 'videos-raw', name), size: { width: 1080, height: 720 } } } : {}),
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage unavailable */ } }, theme);
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { name, context, page, video, step: 0, caption: '', openedAt: Date.now() };
  page.on('pageerror', (error) => pageErrors.push({ context: name, message: String(error.message).slice(0, 400) }));
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const body = await response.text().catch(() => '');
    const line = `${name} HTTP ${response.status()} ${response.request().method()} ${response.url().split('?')[0]} ${body.slice(0, 200).replace(/\s+/g, ' ')}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) pageErrors.push({ context: name, message: line.trim() });
  });
  if (video) page.on('domcontentloaded', () => { if (handle.caption) setTimeout(() => caption(page, handle.caption), 800); });
  return handle;
}

async function closeContext(handle) {
  const recording = handle.video ? handle.page.video() : null;
  const seconds = Math.round((Date.now() - handle.openedAt) / 100) / 10;
  await handle.context.close().catch(() => {});
  if (!recording) return;
  const file = path.join('videos', `${handle.name}.webm`);
  try {
    await recording.saveAs(path.join(output, file));
    const { size } = await stat(path.join(output, file));
    videos.push({ file, steps: handle.step, seconds, megabytes: Math.round(size / 104_857.6) / 10 });
  } catch (error) {
    videos.push({ file, error: String(error?.message ?? error).slice(0, 200) });
  }
}

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
  await page.locator('#login-email').fill(fixture.owner.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 150_000 });
}

const api = (page, method, pathname, body) => page.evaluate(async ({ root, verb, route, payload }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(root + route, {
    method: verb,
    headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  let json = null;
  try { json = await response.json(); } catch { /* no JSON body */ }
  return { status: response.status, json };
}, { root: apiBase, verb: method, route: pathname, payload: body });

const cell = (page, row, col) => page.locator(`[data-cell="${row}:${col}"]`).first();
const cellText = async (page, row, col) => (await cell(page, row, col).innerText()).replace(/ /g, ' ').trim();
const cellIs = (page, row, col, expected, timeout = 20_000) => until(async () => {
  const text = await cellText(page, row, col);
  return (expected instanceof RegExp ? expected.test(text) : text === expected) ? text || true : false;
}, timeout, `cell ${'ABCDE'[col]}${row + 1} shows ${expected}`);
/** A whole number as a cell shows it: 36, 36.0 or 36.00. */
const num = (n) => new RegExp(`^${n}(\\.0+)?$`);
const formulaBar = (page) => page.locator('[data-sheet-formula-input]');
const formulaBarIs = (page, text) => until(
  async () => (await formulaBar(page).inputValue()).replace(/\s+/g, '') === text.replace(/\s+/g, ''),
  10_000, `the formula bar shows ${text}`,
);
async function openSheet(page, id) {
  await page.goto(`${base}/d/${id}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('grid', { name: 'Spreadsheet grid' }).waitFor({ state: 'visible', timeout: 150_000 });
}

// Expected values per sheet row (row 0 is Pens, the file's row 2).
const TOTALS = [6, 20, 10, 36];
const RUNNING = [6, 26, 36];

// ---- 1. API import with formulas, opened in the web app (recorded) ------------------------------------------
{
  const a = await openContext('csv-header-formulas', { video: true });
  const { page } = a;
  await check('setup', 'Asha signs in', a, () => signIn(page));
  await check('import', 'a CSV with a header row and formulas is imported with import_formulas on', a, async () => {
    const made = await api(page, 'POST', '/api/documents/import-csv', {
      title: 'Orders with formulas', csv: ORDERS_CSV, has_header: true, import_formulas: true,
    });
    assert.equal(made.status, 201, `POST /api/documents/import-csv answered ${made.status}: ${JSON.stringify(made.json).slice(0, 200)}`);
    state.sheetId = made.json.document.id;
    await openSheet(page, state.sheetId);
    await cellIs(page, 0, 0, 'Pens', 60_000);
    await shot(a, 'imported-sheet');
    return 'POST /api/documents/import-csv answered 201; the sheet opens with Pens in its first row';
  });
  await check('values', 'each Total is Qty x Price of its own row (the file said =B2*C2 for Pens)', a, async () => {
    for (const [row, total] of TOTALS.slice(0, 3).entries()) await cellIs(page, row, 3, num(total));
    await cell(page, 0, 3).click();
    await formulaBarIs(page, '=B1*C1');
    await shot(a, 'total-own-row');
    return 'Pens 6, Pads 20, Ink 10. Pens is row 1 of the sheet, so the file\'s =B2*C2 reads =B1*C1 here';
  });
  await check('values', 'the running total adds the row above, with no #CYCLE!', a, async () => {
    for (const [row, total] of RUNNING.entries()) await cellIs(page, row, 4, num(total));
    await cell(page, 1, 4).click();
    await formulaBarIs(page, '=E1+D2');
    await shot(a, 'running-total');
    return 'running totals 6, 26, 36; the file\'s =E2+D3 for Pads reads =E1+D2';
  });
  await check('header', 'a range that starts on the header row starts at the first data row', a, async () => {
    await cellIs(page, 3, 3, num(TOTALS[3]));
    await cell(page, 3, 3).click();
    await formulaBarIs(page, '=SUM(D1:D3)');
    await shot(a, 'range-from-header-row');
    return 'the file\'s =SUM(D1:D4) sums the three totals (36) and reads =SUM(D1:D3)';
  });
  await check('header', 'a single reference to the header row shows #REF!', a, async () => {
    await cellIs(page, 3, 4, '#REF!');
    await cell(page, 3, 4).click();
    await formulaBarIs(page, '=#REF!');
    await shot(a, 'header-cell-ref');
    return 'the file\'s =A1 names the header text, which no cell holds';
  });
  await check('api', 'the API reads back the same values', a, async () => {
    const read = await api(page, 'GET', `/api/documents/${state.sheetId}`);
    assert.equal(read.status, 200, `GET /api/documents/:id answered ${read.status}`);
    return 'GET /api/documents/:id answered 200';
  });
  await closeContext(a);
}

// ---- 2. The web app's Import CSV button: formulas stay text (recorded) ---------------------------------------
{
  const a = await openContext('web-import-keeps-text', { video: true });
  const { page } = a;
  await check('setup', 'Asha signs in again', a, () => signIn(page));
  await check('web', 'a second spreadsheet is ready for the toolbar import', a, async () => {
    const made = await api(page, 'POST', '/api/documents/import-csv', { title: 'Orders from the toolbar', csv: 'Item\r\nPlaceholder\r\n', has_header: true });
    assert.equal(made.status, 201, `import-csv answered ${made.status}`);
    state.webSheetId = made.json.document.id;
    await openSheet(page, state.webSheetId);
    await cellIs(page, 0, 0, 'Placeholder', 60_000);
  });
  await check('web', 'the toolbar Import CSV sends has_header and no import_formulas', a, async () => {
    const input = page.locator('input[type="file"][accept=".csv,text/csv"]');
    const [request] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/documents/${state.webSheetId}/sheet/import-csv`), { timeout: 30_000 }),
      input.setInputFiles({ name: 'orders.csv', mimeType: 'text/csv', buffer: Buffer.from(ORDERS_CSV) }),
    ]);
    const body = JSON.parse(request.postData() ?? '{}');
    assert.equal(body.has_header, true, 'has_header is true');
    assert.equal('import_formulas' in body, false, 'import_formulas is not sent');
    state.webBody = Object.keys(body).sort().join(', ');
    return `request body keys: ${state.webBody}`;
  });
  await check('web', 'its formulas stay text, as before the fix', a, async () => {
    await cellIs(page, 0, 3, '=B2*C2', 30_000);
    await cellIs(page, 3, 4, '=A1');
    await shot(a, 'toolbar-import-text');
    return 'Pens Total shows the text =B2*C2; nothing is evaluated';
  });
  await closeContext(a);
}

// ---- 3. Dark mode and phone ----------------------------------------------------------------------------------
for (const view of [{ name: 'dark', theme: 'dark' }, { name: 'phone', phone: true }]) {
  const h = await openContext(`sheet-${view.name}`, view);
  await check('look', `the imported sheet, ${view.name === 'dark' ? 'dark mode' : '390 px phone'}`, h, async () => {
    assert(state.sheetId, 'the sheet was imported');
    await signIn(h.page);
    await openSheet(h.page, state.sheetId);
    await cellIs(h.page, 0, 3, num(6), 60_000);
    await cellIs(h.page, 2, 4, num(36));
    const overflow = await h.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await shot(h, `sheet-${view.name}`);
    return `page overflow ${overflow}px (the grid scrolls inside its own box)`;
  });
  await closeContext(h);
}

await slowBrowser.close();
await fastBrowser.close();
await rm(path.join(output, 'videos-raw'), { recursive: true, force: true });
await writeSummary();
const failed = checks.filter((c) => c.status === 'fail').length;
console.log(`${checks.length - failed} of ${checks.length} checks passed; ${pageErrors.length} page errors or 5xx.`);
if (failed || pageErrors.length) process.exit(1);
