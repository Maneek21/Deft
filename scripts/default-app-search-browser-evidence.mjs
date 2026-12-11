// Browser evidence for #758, run on GitHub Actions only
// (.github/workflows/default-app-search-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-default-app-search-evidence.ts).
//
// One video, one continuous take, each step named in a caption bar:
// 1. Ines Varga, owner of Kestrel Quay Boatworks, signs in.
// 2. Ctrl K finds "Saltmarsh Wren", a record of the Boat register App, whose file has no search block, by its name.
// 3. Ctrl K finds "Sandpiper Rose", saved before the change and given its name by the backfill.
// 4. Ctrl K finds nothing of the App for words only in a record's other fields.
// 5. Choosing the result opens the record.
// 6. On the task "Repaint the hull", References > Attach finds the record by its name and links it.
// The process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_APP_SEARCH_EVIDENCE_FIXTURE;
const output = process.env.DEFT_APP_SEARCH_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_APP_SEARCH_EVIDENCE_FIXTURE and DEFT_APP_SEARCH_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ines, app, boats } = fixture;
const [wren, rose] = boats;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'app-search-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 60;
const CAPTION_LEAD_MS = 2500;
const HOLD_MS = 3500;

const summary = {
  lane: 'APPS (App records found by their title)',
  pull_request: 758,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-default-app-search-evidence.ts)',
  switch: 'none',
  backfilled_records: fixture.backfilled,
  searches: {},
  video_standard: {
    slow_mo_ms: 250, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
  },
  checks: [],
  screenshots: [],
  videos: [],
  console_errors: [],
};

let failed = 0;
const note = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
async function check(page, name, fn) {
  try {
    const detail = await fn();
    note(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    note(name, false, clean(error?.message ?? error).slice(0, 400));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 70)}.png`), fullPage: true }).catch(() => {});
  }
}
const showCaption = (text) => {
  if (window.top !== window) return;
  window.__evidenceCaption = text;
  const paint = () => {
    if (!document.body) return;
    let bar = document.getElementById('evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'evidence-caption';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
        + 'background:rgba(17,24,39,0.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;text-align:center;pointer-events:none';
      document.body.appendChild(bar);
    }
    bar.textContent = window.__evidenceCaption;
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paint, { once: true });
  else paint();
};
let stepNumber = 0;
let currentCaption = '';
async function paintCaption(page) {
  if (currentCaption) await page.evaluate(showCaption, currentCaption).catch(() => {});
}
async function say(page, text) {
  stepNumber += 1;
  currentCaption = `${stepNumber}. ${text}`;
  await page.addInitScript(showCaption, currentCaption);
  await paintCaption(page);
  await page.waitForTimeout(CAPTION_LEAD_MS);
}
let shots = 0;
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
async function webmSeconds(file) {
  const data = await readFile(file);
  const head = data.subarray(0, Math.min(data.length, 65536));
  let scale = 1_000_000;
  const scaleAt = head.indexOf(Buffer.from([0x2a, 0xd7, 0xb1]));
  if (scaleAt >= 0) {
    const size = head[scaleAt + 3] & 0x7f;
    if (size >= 1 && size <= 6 && scaleAt + 4 + size <= head.length) scale = head.readUIntBE(scaleAt + 4, size);
  }
  for (const [marker, read] of [[0x88, (at) => head.readDoubleBE(at)], [0x84, (at) => head.readFloatBE(at)]]) {
    const at = head.indexOf(Buffer.from([0x44, 0x89, marker]));
    if (at >= 0 && at + 3 + (marker & 0x7f) <= head.length) {
      const value = read(at + 3);
      if (Number.isFinite(value) && value > 0) return (value * scale) / 1e9;
    }
  }
  const last = data.lastIndexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  if (last >= 0) {
    let at = last + 4;
    let length = 1;
    while (length < 8 && !(data[at] & (0x80 >> (length - 1)))) length += 1;
    at += length;
    if (data[at] === 0xe7) {
      const size = data[at + 1] & 0x7f;
      if (size >= 1 && size <= 6 && at + 2 + size <= data.length) return (data.readUIntBE(at + 2, size) * scale) / 1e9;
    }
  }
  return null;
}

const browser = await chromium.launch({ headless: true, slowMo: 250 });
const viewport = { width: 1440, height: 960 };
const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
context.setDefaultTimeout(30_000);
context.setDefaultNavigationTimeout(120_000);
const page = await context.newPage();
page.on('pageerror', (error) => { const t = clean(error.message).slice(0, 300); if (!summary.console_errors.includes(t)) summary.console_errors.push(t); });
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  const text = clean(message.text()).slice(0, 300);
  if (text.startsWith('Failed to load resource')) return;
  if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
});

async function signIn(person) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').waitFor({ timeout: 120_000 });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await paintCaption(page);
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(fixture.password);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 120_000 });
}

const palette = page.getByPlaceholder('Search anything...');
async function openPalette() {
  if (await palette.isVisible().catch(() => false)) return;
  await page.locator('body').click({ position: { x: 720, y: 20 } }).catch(() => {});
  await page.keyboard.press('Control+k');
  await palette.waitFor({ timeout: 30_000 });
  await paintCaption(page);
}
async function searchPalette(query) {
  await openPalette();
  await palette.fill('');
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/search' && new URL(r.url()).searchParams.get('q') === query, { timeout: 60_000 });
  await palette.pressSequentially(query, { delay: 60 });
  const response = await answered;
  const body = await response.json().catch(() => null);
  const modules = Array.isArray(body?.modules) ? body.modules : [];
  summary.searches[query] = { status: response.status(), modules: modules.map((m) => ({ title: m.title, module_name: m.module_name, collection_name: m.collection_name })) };
  return modules;
}
const resultButton = (title) => page.locator('button', { hasText: title }).filter({ hasText: `${app.name} · ${app.collection}` });

try {
  await say(page, 'Ines Varga, owner of Kestrel Quay Boatworks, signs in');
  await signIn(ines);
  await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  await say(page, `Ctrl K: "Saltmarsh" finds the ${app.name} record by its name (the App file has no search block)`);
  await check(page, `Ctrl K finds "${wren.name}" as a ${app.name} · ${app.collection} record`, async () => {
    const modules = await searchPalette('Saltmarsh');
    assert.deepEqual(modules.map((m) => m.title), [wren.name]);
    await resultButton(wren.name).first().waitFor({ timeout: 30_000 });
    return `${modules.length} App result`;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'ctrl-k-finds-by-name');

  await say(page, `Ctrl K: "Sandpiper" finds a record saved before the change, named by the backfill`);
  await check(page, `Ctrl K finds "${rose.name}", saved before the change`, async () => {
    const modules = await searchPalette('Sandpiper');
    assert.deepEqual(modules.map((m) => m.title), [rose.name]);
    await resultButton(rose.name).first().waitFor({ timeout: 30_000 });
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'ctrl-k-finds-older-record');

  await say(page, `Ctrl K: words only in other fields ("yardmaster", "BT-17") find no ${app.name} record`);
  await check(page, 'a word from the Notes field finds no App record', async () => {
    const modules = await searchPalette('yardmaster');
    assert.deepEqual(modules, []);
    assert.equal(await resultButton(wren.name).count(), 0);
  });
  await check(page, 'a value of the Code field finds no App record', async () => {
    const modules = await searchPalette('BT-17');
    assert.deepEqual(modules, []);
    assert.equal(await resultButton(wren.name).count(), 0);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'ctrl-k-other-fields-not-searched');

  await say(page, `Choosing "${wren.name}" opens the record`);
  await check(page, 'the result opens the record page', async () => {
    await searchPalette('Saltmarsh');
    await resultButton(wren.name).first().click();
    await page.waitForURL((u) => u.pathname.startsWith(`/modules/${app.slug}`), { timeout: 120_000 });
    await page.getByText(wren.name).first().waitFor({ timeout: 120_000 });
    await paintCaption(page);
    return new URL(page.url()).pathname;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'record-opened');

  await say(page, `Task "${fixture.taskTitle}": References > Attach finds "${wren.name}" by its name and links it`);
  await check(page, 'the task record picker finds the record by its name and links it', async () => {
    await page.goto(`${base}/tasks?project=${fixture.projectId}&task=${fixture.taskId}#references`, { waitUntil: 'domcontentloaded' });
    const section = page.getByRole('region', { name: 'App records' }).or(page.locator('section[aria-label="App records"]')).first();
    await section.waitFor({ timeout: 120_000 });
    await paintCaption(page);
    await section.getByRole('button', { name: 'Attach' }).click();
    const picker = section.getByPlaceholder('Search app records…');
    await picker.waitFor();
    await picker.pressSequentially('Saltmarsh', { delay: 60 });
    const found = section.locator('button', { hasText: wren.name });
    await found.first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1200);
    await shot(page, 'task-picker-finds-by-name');
    await found.first().click();
    await section.getByRole('link', { name: new RegExp(wren.name) }).first().waitFor({ timeout: 60_000 });
    const linked = clean(await section.innerText());
    assert.match(linked, new RegExp(`${app.name} · ${app.collection}`));
    return linked.slice(0, 200);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'task-record-linked');
} catch (error) {
  note('the journey ran to the end', false, clean(error?.message ?? error).slice(0, 400));
}

const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'default-app-search.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/default-app-search.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
  note('video is under 10 MB', size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  note(`video runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s`);
}
await browser.close().catch(() => {});
summary.passed = summary.checks.filter((c) => c.pass).length;
summary.failed = summary.checks.filter((c) => !c.pass).length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`${summary.passed} passed, ${summary.failed} failed`);
process.exit(failed > 0 ? 1 : 0);
