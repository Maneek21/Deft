// Evidence pack for #711: a project's Docs tab and a task's linked documents. CI only
// (see .github/workflows/projdocs-evidence.yml).
//
// It drives the real web app in Chromium against a real API and a disposable database, and writes:
//   NN-name.png        numbered full-page screenshots
//   videos/*.webm      one continuous recording per journey, with a caption bar naming each step
//   summary.json       every check with pass or fail
//   failures/*         a screenshot and the page text for each failed check
//
// Four phases, because the switches are read by the API when it starts:
//   on         DEFT_PROJECT_DOCS_ENABLED=true: linking and removing, the access rules, phone and dark mode
//   off        DEFT_PROJECT_DOCS_ENABLED=false: no Docs view, no Linked docs tab, every route 404
//   again      DEFT_PROJECT_DOCS_ENABLED=true: every link made before is still there; with Sheets on, a
//              spreadsheet linked to the project is listed in its Docs view
//   sheetsoff  DEFT_PROJECT_DOCS_ENABLED=true, DEFT_SHEETS_ENABLED=false: that spreadsheet is listed nowhere,
//              and linking it is refused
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

const phase = ['off', 'again', 'sheetsoff'].includes(process.argv[2]) ? process.argv[2] : 'on';
const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const budgetMs = Number(process.env.DEFT_EVIDENCE_BUDGET_MS ?? (phase === 'on' ? 18 * 60_000 : 4 * 60_000));
const deadline = Date.now() + budgetMs;
const SLOW_MO = 300;
const HOLD_MS = 1_500;
const SHOT_HOLD_MS = 1_200;
const MIN_VIDEO_SECONDS = 30;

await mkdir(path.join(output, 'videos'), { recursive: true });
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

const OPEN_DRIVE = 'Fair Shared Drive';
const PRIVATE_DRIVE = 'Fair Budget Drive';
const OPEN_DOC = 'Fair run sheet';
const PRIVATE_DOC = 'Sponsor budget';
const SHEET = 'Stall fees sheet';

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
    feature: 'projdocs-711',
    // On a pull request GITHUB_SHA is a merge commit; the workflow passes the evidence head and its base (the feature head).
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    switches: {
      on: { DEFT_PROJECT_DOCS_ENABLED: 'true' },
      off: { DEFT_PROJECT_DOCS_ENABLED: 'false' },
      again: { DEFT_PROJECT_DOCS_ENABLED: 'true', DEFT_SHEETS_ENABLED: 'true' },
      sheetsoff: { DEFT_PROJECT_DOCS_ENABLED: 'true', DEFT_SHEETS_ENABLED: 'false' },
    },
    totals: { checks: checks.length, passed: checks.length - failed, failed },
    allPassed: failed === 0 && checks.length > 0,
    knownLimits: [
      'The drives and documents, and the links to the guest\'s and the member\'s tasks, are made through the API as setup; linking and removing in the web app is shown on the project and on the owner\'s task.',
      'Unset, DEFT_PROJECT_DOCS_ENABLED is off in production and on in development and test; this run sets it explicitly in each phase.',
      'A link is a pointer and grants no access: a person sees a linked drive or document only if they can already open it, and one they cannot open gives no row and no count.',
      '"+ New doc" from a project is deferred (owner ruling); a document is made in a drive and then linked.',
      'Links write no task activity and send no live socket update; another viewer sees a new link on their next load or focus.',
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
const pageText = async (page) => (await page.locator('body').innerText()).replace(/ /g, ' ');
const seen = (page, text) => page.getByText(text, { exact: true }).filter({ visible: true }).first();

// ---- Project Docs helpers --------------------------------------------------------------------------------------
const projectUrl = (view) => `${base}/tasks?project=${fixture.projectId}${view ? `&view=${view}` : ''}`;
const taskUrl = (task, hash = '') => `${base}/tasks?project=${fixture.projectId}&task=${task.key}${hash}`;
const docsTab = (page) => page.locator('[data-testid="project-docs-tab"]');
const docsTabText = async (page) => (await docsTab(page).innerText()).replace(/ /g, ' ');
const rowTitles = async (scope) => (await scope.locator('[data-testid="linked-docs-row-title"]').allInnerTexts()).map((t) => t.trim());
const menuItem = (page, name) => page.getByRole('menuitemradio', { name, exact: true }).or(page.getByRole('menuitem', { name, exact: true })).first();
const linkedDocsTab = (page) => page.getByRole('button', { name: /^Linked docs/ }).first();
const pressed = (page, name) => page.getByRole('button', { name, exact: true }).first().getAttribute('aria-pressed');

/** What the API lists for a project or a task, as the signed-in person. */
async function listed(page, kind, id) {
  const answer = await api(page, 'GET', `/api/${kind}s/${id}/documents`);
  return {
    status: answer.status,
    drives: (answer.json?.linked_drives ?? []).map((drive) => drive.name),
    docs: (answer.json?.linked ?? []).map((doc) => doc.title),
  };
}

/** Opens a project's Docs view and waits for its first page (both headings). */
async function openDocsView(page) {
  await page.goto(projectUrl('docs'), { waitUntil: 'domcontentloaded' });
  await docsTab(page).waitFor({ state: 'visible', timeout: 150_000 });
  await until(async () => /Linked documents/i.test(await docsTabText(page)), 60_000, 'the Docs view shows its lists');
}

/** Opens a task's panel on its Linked docs tab. */
async function openTaskLinkedDocs(page, task) {
  await page.goto(taskUrl(task), { waitUntil: 'domcontentloaded' });
  await seen(page, task.title).waitFor({ state: 'visible', timeout: 150_000 });
  await linkedDocsTab(page).click();
  await until(async () => (await page.locator('[data-testid="linked-docs"]').count()) > 0, 30_000, 'the Linked docs tab shows its list');
}

/** "Link a drive", choosing `name` in the form's Drive menu. */
async function linkDrive(page, name) {
  await docsTab(page).getByRole('button', { name: 'Link a drive', exact: true }).click();
  const form = page.locator('[data-testid="link-project-drive-form"]');
  await form.waitFor({ state: 'visible' });
  const select = form.getByRole('button', { name: /^Drive:/ });
  await select.waitFor({ state: 'visible', timeout: 30_000 });
  if (!(await select.getAttribute('aria-label'))?.endsWith(`: ${name}`)) {
    await select.click();
    await menuItem(page, name).click();
  }
  await until(async () => (await select.getAttribute('aria-label')) === `Drive: ${name}`, 10_000, `the Drive menu shows ${name}`);
  await form.getByRole('button', { name: 'Link', exact: true }).click();
  await form.waitFor({ state: 'detached', timeout: 30_000 });
  await until(async () => (await docsTabText(page)).includes(name), 30_000, `the linked drive "${name}" shows`);
}

/** "Link a document" in `scope`, picking each title from its drive. */
async function linkDocuments(page, scope, picks) {
  await scope.getByRole('button', { name: 'Link a document', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Link a document' }).first();
  await dialog.waitFor({ state: 'visible' });
  for (const { drive, title } of picks) {
    await dialog.getByRole('button', { name: /^Where to look:/ }).click();
    await menuItem(page, drive).click();
    const option = dialog.getByRole('option', { name: title });
    await option.waitFor({ state: 'visible', timeout: 30_000 });
    await option.click();
    await until(async () => (await option.getAttribute('aria-selected')) === 'true', 10_000, `"${title}" is selected`);
  }
  return dialog;
}

const LINK_REFUSED = [403, 404];

// =================================================================================================================
// Phase ON
// =================================================================================================================
async function linkJourney() {
  const a = await openContext('projdocs-1-link-drives-and-docs', { video: true });
  const { page } = a;
  await check('setup', 'Asha (owner) signs in', a, () => signIn(page, fixture.owner));
  await check('setup', 'an open drive and a private drive, one document in each (made through the API)', a, async () => {
    const open = await api(page, 'POST', '/api/drives', { name: OPEN_DRIVE, kind: 'open' });
    assert.equal(open.status, 201, `POST /api/drives (open) answered ${open.status}: ${JSON.stringify(open.json).slice(0, 200)}`);
    state.openDriveId = open.json.drive.id;
    const closed = await api(page, 'POST', '/api/drives', { name: PRIVATE_DRIVE, kind: 'private' });
    assert.equal(closed.status, 201, `POST /api/drives (private) answered ${closed.status}: ${JSON.stringify(closed.json).slice(0, 200)}`);
    state.privateDriveId = closed.json.drive.id;
    const doc1 = await api(page, 'POST', '/api/documents', { drive_id: state.openDriveId, title: OPEN_DOC });
    assert.equal(doc1.status, 201, `POST /api/documents answered ${doc1.status}: ${JSON.stringify(doc1.json).slice(0, 200)}`);
    state.openDocId = doc1.json.document.id;
    const doc2 = await api(page, 'POST', '/api/documents', { drive_id: state.privateDriveId, title: PRIVATE_DOC });
    assert.equal(doc2.status, 201, `POST /api/documents answered ${doc2.status}: ${JSON.stringify(doc2.json).slice(0, 200)}`);
    state.privateDocId = doc2.json.document.id;
  });
  await check('project', 'the project offers a Docs view beside its task views', a, async () => {
    await page.goto(projectUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Docs view', exact: true }).waitFor({ state: 'visible', timeout: 150_000 });
    await shot(page, 'project-docs-pill');
  });
  await check('project', 'the Docs view starts empty, and Docs is the one pressed view', a, async () => {
    await page.getByRole('button', { name: 'Docs view', exact: true }).click();
    await docsTab(page).waitFor({ state: 'visible', timeout: 60_000 });
    await until(async () => (await docsTabText(page)).includes(`No drive linked to ${fixture.projectName} yet`), 60_000, 'the empty drive line shows');
    await until(async () => (await docsTabText(page)).includes('No documents linked to this project yet'), 30_000, 'the empty documents state shows');
    assert.equal(await pressed(page, 'Docs view'), 'true', 'Docs view is pressed');
    assert.equal(await pressed(page, 'Board view'), 'false', 'Board view is not pressed while Docs is shown');
    await shot(page, 'project-docs-empty');
  });
  await check('project', `"Link a drive" links ${OPEN_DRIVE}`, a, async () => {
    need(state.openDriveId, 'the drives were created');
    await linkDrive(page, OPEN_DRIVE);
    await shot(page, 'project-drive-linked');
  });
  await check('project', `a second drive, ${PRIVATE_DRIVE}, is linked too`, a, async () => {
    need(state.privateDriveId, 'the drives were created');
    await linkDrive(page, PRIVATE_DRIVE);
    const text = await docsTabText(page);
    assert(text.includes(OPEN_DRIVE) && text.includes(PRIVATE_DRIVE), 'both linked drives show');
    await shot(page, 'project-two-drives');
  });
  await check('project', 'a linked drive shows its documents in place, and folds away and opens again', a, async () => {
    // A linked drive starts open (space-docs-tab.tsx LinkedDrive).
    await until(async () => (await docsTabText(page)).includes(OPEN_DOC), 30_000, `"${OPEN_DOC}" shows inside the drive`);
    await shot(page, 'project-drive-expanded');
    await docsTab(page).getByRole('button', { name: `Collapse ${OPEN_DRIVE}`, exact: true }).click();
    await until(async () => !(await docsTabText(page)).includes(OPEN_DOC), 15_000, `"${OPEN_DOC}" folds away`);
    await docsTab(page).getByRole('button', { name: `Expand ${OPEN_DRIVE}`, exact: true }).click();
    await until(async () => (await docsTabText(page)).includes(OPEN_DOC), 30_000, `"${OPEN_DOC}" shows again`);
  });
  await check('project', '"Link a document" picks one document from each drive and links both', a, async () => {
    need(state.openDocId && state.privateDocId, 'the documents were created');
    const dialog = await linkDocuments(page, docsTab(page), [{ drive: OPEN_DRIVE, title: OPEN_DOC }, { drive: PRIVATE_DRIVE, title: PRIVATE_DOC }]);
    await shot(page, 'project-link-picker');
    await dialog.getByRole('button', { name: 'Link 2 documents', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: 30_000 });
    await until(async () => (await rowTitles(docsTab(page))).length === 2, 30_000, 'two linked documents show');
    assert.deepEqual((await rowTitles(docsTab(page))).sort(), [OPEN_DOC, PRIVATE_DOC].sort());
    await shot(page, 'project-two-docs');
  });
  await check('project', 'a linked document opens from the Docs view', a, async () => {
    await docsTab(page).locator('[data-testid="linked-docs-row"]').filter({ hasText: OPEN_DOC }).first().click();
    await page.waitForURL((url) => url.pathname === `/d/${state.openDocId}`, { timeout: 60_000 });
    await docBody(page).waitFor({ state: 'visible', timeout: 150_000 });
    await shot(page, 'project-doc-opened');
  });
  await check('task', `${fixture.ownerTask.key}: the Linked docs tab starts empty`, a, async () => {
    await openTaskLinkedDocs(page, fixture.ownerTask);
    await until(async () => /No documents linked to this task yet/.test(await pageText(page)), 30_000, 'the empty state shows');
    await shot(page, 'task-linked-empty');
  });
  await check('task', `${fixture.ownerTask.key}: "Link a document" links ${OPEN_DOC}, and the tab counts it`, a, async () => {
    const list = page.locator('[data-testid="linked-docs"]');
    const dialog = await linkDocuments(page, list, [{ drive: OPEN_DRIVE, title: OPEN_DOC }]);
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: 30_000 });
    await until(async () => (await rowTitles(list)).join('|') === OPEN_DOC, 30_000, 'the linked document shows');
    await until(async () => /^Linked docs\s*1$/.test((await linkedDocsTab(page).innerText()).trim()), 15_000, 'the tab shows 1');
    await shot(page, 'task-linked-one');
  });
  await check('task', `${fixture.ownerTask.key}: "Remove" takes the link away and the document stays`, a, async () => {
    await page.getByRole('button', { name: `Remove the link to ${OPEN_DOC}`, exact: true }).click();
    await until(async () => /No documents linked to this task yet/.test(await pageText(page)), 30_000, 'the empty state shows again');
    const doc = await api(page, 'GET', `/api/documents/${state.openDocId}`);
    assert.equal(doc.status, 200, `the document still opens (answered ${doc.status})`);
    await shot(page, 'task-link-removed');
  });
  await check('setup', `both documents linked to ${fixture.guestTask.key} and ${fixture.memberTask.key} (through the API)`, a, async () => {
    for (const task of [fixture.guestTask, fixture.memberTask]) {
      for (const documentId of [state.openDocId, state.privateDocId]) {
        const answer = await api(page, 'POST', `/api/tasks/${task.id}/documents`, { document_id: documentId });
        assert.equal(answer.status, 200, `linking to ${task.key} answered ${answer.status}: ${JSON.stringify(answer.json).slice(0, 200)}`);
      }
      const seenByAsha = await listed(page, 'task', task.id);
      assert.deepEqual(seenByAsha.docs.sort(), [OPEN_DOC, PRIVATE_DOC].sort(), `${task.key} lists both for Asha`);
    }
  });
  await closeContext(a);
}

/** Who must not see what: a member without the private drive, a guest, and someone in another workspace. */
async function accessChecks() {
  const meera = await openContext('access-member');
  await check('access', 'Meera (member, not in the private drive) signs in', meera, () => signIn(meera.page, fixture.member));
  await check('access', 'Meera: the Docs view shows the open drive and its document, and nothing of the private drive', meera, async () => {
    const { page } = meera;
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).length > 0, 30_000, 'a linked document shows');
    const text = await docsTabText(page);
    assert(text.includes(OPEN_DRIVE), `"${OPEN_DRIVE}" shows`);
    assert(!text.includes(PRIVATE_DRIVE) && !text.includes(PRIVATE_DOC), 'nothing of the private drive shows');
    assert.deepEqual(await rowTitles(docsTab(page)), [OPEN_DOC]);
    const api1 = await listed(page, 'project', fixture.projectId);
    assert.equal(api1.status, 200);
    assert.deepEqual([api1.drives, api1.docs], [[OPEN_DRIVE], [OPEN_DOC]], 'the API lists one drive and one document');
    await shot(page, 'access-member-project-docs');
    return 'the API lists 1 drive and 1 document of 2 each';
  });
  await check('access', `Meera: ${fixture.memberTask.key}'s Linked docs shows and counts only the document she can open`, meera, async () => {
    const { page } = meera;
    await openTaskLinkedDocs(page, fixture.memberTask);
    await until(async () => (await rowTitles(page.locator('[data-testid="linked-docs"]'))).length === 1, 30_000, 'one linked document shows');
    assert.deepEqual(await rowTitles(page.locator('[data-testid="linked-docs"]')), [OPEN_DOC]);
    assert(!(await pageText(page)).includes(PRIVATE_DOC), `"${PRIVATE_DOC}" must not show`);
    assert.match((await linkedDocsTab(page).innerText()).trim(), /^Linked docs\s*1$/, 'the tab counts 1');
    await shot(page, 'access-member-task-docs');
  });
  await check('access', 'Meera: linking the private document or the private drive is refused', meera, async () => {
    const { page } = meera;
    const doc = await api(page, 'POST', `/api/tasks/${fixture.memberTask.id}/documents`, { document_id: need(state.privateDocId, 'the documents were created') });
    const drive = await api(page, 'POST', `/api/projects/${fixture.projectId}/drives`, { drive_id: need(state.privateDriveId, 'the drives were created') });
    assert(LINK_REFUSED.includes(doc.status), `linking the private document answered ${doc.status}`);
    assert(LINK_REFUSED.includes(drive.status), `linking the private drive answered ${drive.status}`);
    return `the API answered ${doc.status} and ${drive.status}`;
  });
  await closeContext(meera);

  const kabir = await openContext('access-guest');
  await check('access', 'Kabir (guest, named on one task) signs in', kabir, () => signIn(kabir.page, fixture.guest));
  await check('access', 'Kabir: the Docs view shows no linked drive and no linked document', kabir, async () => {
    const { page } = kabir;
    await openDocsView(page);
    await until(async () => (await docsTabText(page)).includes('No documents linked to this project yet'), 30_000, 'the empty documents state shows');
    const text = await docsTabText(page);
    for (const name of [OPEN_DRIVE, PRIVATE_DRIVE, OPEN_DOC, PRIVATE_DOC]) assert(!text.includes(name), `"${name}" must not show`);
    const answer = await listed(page, 'project', fixture.projectId);
    assert.deepEqual([answer.status, answer.drives, answer.docs], [200, [], []], 'the API lists nothing');
    await shot(page, 'access-guest-project-docs');
  });
  await check('access', `Kabir: ${fixture.guestTask.key}'s Linked docs is empty, although two documents are linked to it`, kabir, async () => {
    const { page } = kabir;
    await openTaskLinkedDocs(page, fixture.guestTask);
    await until(async () => /No documents linked to this task yet/.test(await pageText(page)), 30_000, 'the empty state shows');
    const text = await pageText(page);
    assert(!text.includes(OPEN_DOC) && !text.includes(PRIVATE_DOC), 'neither document shows');
    const answer = await listed(page, 'task', fixture.guestTask.id);
    assert.deepEqual([answer.status, answer.docs], [200, []], 'the API lists nothing');
    await shot(page, 'access-guest-task-docs');
  });
  await check('access', `Kabir: a task he cannot see (${fixture.memberTask.key}) answers 404, and linking to it is refused`, kabir, async () => {
    const { page } = kabir;
    const list = await listed(page, 'task', fixture.memberTask.id);
    const link = await api(page, 'POST', `/api/tasks/${fixture.memberTask.id}/documents`, { document_id: need(state.openDocId, 'the documents were created') });
    assert.equal(list.status, 404, `listing answered ${list.status}`);
    assert(LINK_REFUSED.includes(link.status), `linking answered ${link.status}`);
    return `the API answered ${list.status} and ${link.status}`;
  });
  await closeContext(kabir);

  const lena = await openContext('access-outsider');
  await check('access', 'Lena (another workspace) signs in', lena, () => signIn(lena.page, fixture.outsider));
  await check('access', 'Lena: the project and its links are refused, and the page shows none of them', lena, async () => {
    const { page } = lena;
    await page.goto(projectUrl('docs'), { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
    await sleep(2_000);
    const text = await pageText(page);
    for (const name of [fixture.projectName, OPEN_DRIVE, PRIVATE_DRIVE, OPEN_DOC, PRIVATE_DOC]) assert(!text.includes(name), `"${name}" must not show`);
    const project = await listed(page, 'project', fixture.projectId);
    const task = await listed(page, 'task', fixture.memberTask.id);
    assert.equal(project.status, 404, `the project list answered ${project.status}`);
    assert.equal(task.status, 404, `the task list answered ${task.status}`);
    await shot(page, 'access-outsider');
    return `the API answered ${project.status} and ${task.status}`;
  });
  await closeContext(lena);
}

/** Extra time each phone step stays on screen: the phone journey is short, and its video must run 30 s or more. */
const PHONE_HOLD_MS = 4_500;
async function phoneJourney() {
  const p = await openContext('projdocs-2-phone', { video: true, phone: true });
  const { page } = p;
  await check('phone', 'Asha signs in on a phone', p, () => signIn(page, fixture.owner));
  await check('phone', 'the Docs view on a phone: two drives and two documents', p, async () => {
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).length === 2, 30_000, 'two linked documents show');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(overflow <= 1, `the page scrolls sideways by ${overflow}px`);
    await sleep(PHONE_HOLD_MS);
    await shot(page, 'phone-project-docs');
  });
  await check('phone', 'a linked drive folds away and opens again on a phone', p, async () => {
    // Open from the start: the document shows twice, inside its drive and in the linked documents.
    await until(async () => (await docsTabText(page)).split(PRIVATE_DOC).length > 2, 30_000, `"${PRIVATE_DOC}" shows inside the drive too`);
    await docsTab(page).getByRole('button', { name: `Collapse ${PRIVATE_DRIVE}`, exact: true }).click();
    await until(async () => (await docsTabText(page)).split(PRIVATE_DOC).length === 2, 15_000, `the drive folds away`);
    await docsTab(page).getByRole('button', { name: `Expand ${PRIVATE_DRIVE}`, exact: true }).click();
    await until(async () => (await docsTabText(page)).split(PRIVATE_DOC).length > 2, 30_000, `"${PRIVATE_DOC}" shows inside the drive again`);
    await sleep(PHONE_HOLD_MS);
    await shot(page, 'phone-drive-expanded');
  });
  await check('phone', `${fixture.memberTask.key}: Linked docs on a phone lists both documents`, p, async () => {
    await openTaskLinkedDocs(page, fixture.memberTask);
    await until(async () => (await rowTitles(page.locator('[data-testid="linked-docs"]'))).length === 2, 30_000, 'two linked documents show');
    await sleep(PHONE_HOLD_MS);
    await shot(page, 'phone-task-docs');
  });
  await check('phone', 'a linked document opens from the task on a phone', p, async () => {
    await page.locator('[data-testid="linked-docs"] [data-testid="linked-docs-row"]').filter({ hasText: PRIVATE_DOC }).first().click();
    await page.waitForURL((url) => url.pathname === `/d/${state.privateDocId}`, { timeout: 60_000 });
    await docBody(page).waitFor({ state: 'visible', timeout: 150_000 });
    await sleep(PHONE_HOLD_MS);
    await shot(page, 'phone-doc-opened');
  });
  // Hold the last screen, so the recording is comfortably over its 30 s minimum.
  await sleep(PHONE_HOLD_MS);
  await closeContext(p);
}

async function darkMode() {
  const d = await openContext('dark', { theme: 'dark' });
  const { page } = d;
  await check('dark', 'Asha signs in (dark theme)', d, () => signIn(page, fixture.owner));
  await check('dark', 'the Docs view in the dark theme', d, async () => {
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).length === 2, 30_000, 'two linked documents show');
    const dark = await page.evaluate(() => document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark');
    assert(dark, 'the page is in the dark theme');
    await shot(page, 'dark-project-docs');
  });
  await check('dark', `${fixture.memberTask.key}: Linked docs in the dark theme`, d, async () => {
    await openTaskLinkedDocs(page, fixture.memberTask);
    await until(async () => (await rowTitles(page.locator('[data-testid="linked-docs"]'))).length === 2, 30_000, 'two linked documents show');
    await shot(page, 'dark-task-docs');
  });
  await closeContext(d);
}

// =================================================================================================================
// Phase OFF: DEFT_PROJECT_DOCS_ENABLED=false
// =================================================================================================================
async function switchOff() {
  const a = await openContext('off');
  const { page } = a;
  await check('switch-off', 'Asha signs in', a, () => signIn(page, fixture.owner));
  await check('switch-off', 'the server says project docs are off', a, async () => {
    const answer = await api(page, 'GET', '/api/linked-documents/capabilities');
    assert.deepEqual([answer.status, answer.json?.enabled], [200, false]);
  });
  await check('switch-off', 'the project has no Docs view', a, async () => {
    await page.goto(projectUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Board view', exact: true }).waitFor({ state: 'visible', timeout: 150_000 });
    await sleep(2_000);
    assert.equal(await page.getByRole('button', { name: 'Docs view', exact: true }).count(), 0, 'no Docs view button');
    await shot(page, 'off-project-no-docs');
  });
  await check('switch-off', 'a saved ?view=docs link shows the tasks, not the Docs view', a, async () => {
    await page.goto(projectUrl('docs'), { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Board view', exact: true }).waitFor({ state: 'visible', timeout: 150_000 });
    await seen(page, fixture.ownerTask.title).waitFor({ state: 'visible', timeout: 60_000 });
    assert.equal(await docsTab(page).count(), 0, 'no Docs view');
    await shot(page, 'off-docs-link');
  });
  await check('switch-off', `${fixture.memberTask.key}: no Linked docs tab, and a #docs link opens Description`, a, async () => {
    await page.goto(taskUrl(fixture.memberTask, '#docs'), { waitUntil: 'domcontentloaded' });
    await seen(page, fixture.memberTask.title).waitFor({ state: 'visible', timeout: 150_000 });
    await page.getByRole('button', { name: /^Description/ }).first().waitFor({ state: 'visible', timeout: 30_000 });
    await sleep(2_000);
    assert.equal(await page.getByRole('button', { name: /^Linked docs/ }).count(), 0, 'no Linked docs tab');
    const text = await pageText(page);
    assert(!text.includes(OPEN_DOC) && !text.includes(PRIVATE_DOC), 'no linked document shows');
    await shot(page, 'off-task-no-linked-docs');
  });
  await check('switch-off', 'every project docs route answers 404', a, async () => {
    const routes = [
      ['GET', `/api/projects/${fixture.projectId}/documents`],
      ['POST', `/api/projects/${fixture.projectId}/documents`, { document_id: state.openDocId ?? 'x' }],
      ['DELETE', `/api/projects/${fixture.projectId}/documents/${state.openDocId ?? 'x'}`],
      ['POST', `/api/projects/${fixture.projectId}/drives`, { drive_id: state.openDriveId ?? 'x' }],
      ['DELETE', `/api/projects/${fixture.projectId}/drives/${state.openDriveId ?? 'x'}`],
      ['GET', `/api/tasks/${fixture.memberTask.id}/documents`],
      ['POST', `/api/tasks/${fixture.memberTask.id}/documents`, { document_id: state.openDocId ?? 'x' }],
      ['DELETE', `/api/tasks/${fixture.memberTask.id}/documents/${state.openDocId ?? 'x'}`],
    ];
    const wrong = [];
    for (const [method, route, body] of routes) {
      const answer = await api(page, method, route, body);
      if (answer.status !== 404) wrong.push(`${method} ${route} answered ${answer.status}`);
    }
    assert.equal(wrong.length, 0, wrong.join('; '));
    return `${routes.length} routes, each 404`;
  });
  await closeContext(a);
}

// =================================================================================================================
// Phase AGAIN: the switch on once more
// =================================================================================================================
async function switchOnAgain() {
  const a = await openContext('again');
  const { page } = a;
  await check('switch-on-again', 'Asha signs in', a, () => signIn(page, fixture.owner));
  await check('switch-on-again', 'every link made before the switch went off is still there', a, async () => {
    const project = await listed(page, 'project', fixture.projectId);
    assert.deepEqual([project.status, project.drives.sort(), project.docs.sort()], [200, [OPEN_DRIVE, PRIVATE_DRIVE].sort(), [OPEN_DOC, PRIVATE_DOC].sort()]);
    for (const task of [fixture.guestTask, fixture.memberTask]) {
      const listedTask = await listed(page, 'task', task.id);
      assert.deepEqual([listedTask.status, listedTask.docs.sort()], [200, [OPEN_DOC, PRIVATE_DOC].sort()], `${task.key}`);
    }
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).length === 2, 30_000, 'two linked documents show');
    await shot(page, 'again-project-docs');
    return 'the project lists 2 drives and 2 documents; each of the two tasks lists 2 documents';
  });
  await check('sheets-on', `Sheets on: a spreadsheet, ${SHEET}, linked to the project is listed in its Docs view`, a, async () => {
    const made = await api(page, 'POST', '/api/documents', { drive_id: state.openDriveId, kind: 'spreadsheet', title: SHEET });
    assert.equal(made.status, 201, `POST /api/documents (spreadsheet) answered ${made.status}: ${JSON.stringify(made.json).slice(0, 200)}`);
    state.sheetId = made.json.document.id;
    const linked = await api(page, 'POST', `/api/projects/${fixture.projectId}/documents`, { document_id: state.sheetId });
    assert.equal(linked.status, 200, `linking the spreadsheet answered ${linked.status}`);
    const project = await listed(page, 'project', fixture.projectId);
    assert.deepEqual([project.status, project.docs.sort()], [200, [OPEN_DOC, PRIVATE_DOC, SHEET].sort()]);
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).includes(SHEET), 30_000, 'the spreadsheet shows in the Docs view');
    await shot(page, 'sheets-on-project-docs');
    return `the project lists ${project.docs.length} documents, the spreadsheet among them`;
  });
  await closeContext(a);
}

// =================================================================================================================
// Phase SHEETSOFF: project docs on, DEFT_SHEETS_ENABLED=false
// =================================================================================================================
async function sheetsOff() {
  const a = await openContext('sheetsoff');
  const { page } = a;
  await check('sheets-off', 'Asha signs in', a, () => signIn(page, fixture.owner));
  await check('sheets-off', `Sheets off: ${SHEET} is listed nowhere on the project; the two documents still are`, a, async () => {
    need(state.sheetId, 'the spreadsheet from the again phase');
    const project = await listed(page, 'project', fixture.projectId);
    assert.deepEqual([project.status, project.docs.sort()], [200, [OPEN_DOC, PRIVATE_DOC].sort()]);
    await openDocsView(page);
    await until(async () => (await rowTitles(docsTab(page))).length === 2, 30_000, 'two linked documents show');
    assert(!(await docsTabText(page)).includes(SHEET), 'the spreadsheet does not show');
    await shot(page, 'sheets-off-project-docs');
    return 'the project lists 2 documents, and not the spreadsheet';
  });
  await check('sheets-off', `Sheets off: linking ${SHEET} to ${fixture.memberTask.key} is refused, as a document that does not exist`, a, async () => {
    need(state.sheetId, 'the spreadsheet from the again phase');
    const refused = await api(page, 'POST', `/api/tasks/${fixture.memberTask.id}/documents`, { document_id: state.sheetId });
    assert.deepEqual([refused.status, refused.json], [404, { error: 'Document not found', code: 'NOT_FOUND' }]);
    const task = await listed(page, 'task', fixture.memberTask.id);
    assert(!task.docs.includes(SHEET), 'the task does not list it');
    await openTaskLinkedDocs(page, fixture.memberTask);
    assert(!(await pageText(page)).includes(SHEET), 'the task panel does not show it');
    await shot(page, 'sheets-off-task-docs');
    return '404 Document not found; the task lists no spreadsheet';
  });
  await closeContext(a);
}

try {
  if (phase === 'on') {
    await linkJourney();
    await accessChecks();
    await phoneJourney();
    await darkMode();
  } else if (phase === 'off') {
    await switchOff();
  } else if (phase === 'sheetsoff') {
    await sheetsOff();
  } else {
    await switchOnAgain();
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

if (phase === 'on') {
  await check('run', `videos: each is at least ${MIN_VIDEO_SECONDS} s long and under 10 MB`, null, async () => {
    assert(videos.length > 0, 'no video was recorded');
    const wrong = [];
    for (const video of videos) {
      if (video.error) wrong.push(`${video.file} was not saved: ${video.error}`);
      else if (!(video.bytes > 0 && video.bytes < 10 * 1024 * 1024)) wrong.push(`${video.file} is ${video.megabytes} MB`);
      else if (!(video.seconds >= MIN_VIDEO_SECONDS)) wrong.push(`${video.file} is only ${video.seconds} s long`);
    }
    assert.equal(wrong.length, 0, wrong.join('; '));
    return videos.map((video) => `${video.file} ${video.seconds} s, ${video.megabytes} MB, ${video.steps} steps`).join('; ');
  });
}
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
await writeSummary();
const failed = checks.filter((entry) => entry.phase === phase && entry.status === 'fail');
console.log(`${phase} phase: ${checks.filter((entry) => entry.phase === phase).length} checks, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
