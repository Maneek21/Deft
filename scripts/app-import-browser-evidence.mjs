// Browser evidence for the App import approval wording (#753), run on GitHub
// Actions only (.github/workflows/app-import-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-app-import-evidence.ts).
//
// One video, one continuous take. Each step is named in a caption bar that
// stays on through page loads, starts after the caption has had time to be
// read, and is held on its final state:
// 1. Ines Ward signs in. Her home page does not call her inbox empty while
//    Ledger's App import waits; it says an approval is waiting and links to
//    the Inbox. The waiting item is named "App record import", never Module.
// 2. She follows the link. The approval card in the Inbox reads "Import App
//    records" and shows a summary (App, record count, three names and how
//    many more), not the rows, and nothing in it runs past its edge.
// 3. The same card at phone width: still a summary, still inside the card.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_APP_IMPORT_EVIDENCE_FIXTURE;
const output = process.env.DEFT_APP_IMPORT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_APP_IMPORT_EVIDENCE_FIXTURE and DEFT_APP_IMPORT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ines, contacts } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'app-import-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 120;
const CAPTION_LEAD_MS = 3000;
const HOLD_MS = 4500;
const EMPTY_LINE = 'your inbox is empty';
const SUMMARY_LINES = [
  'App: Contacts',
  `Records: ${contacts.length}`,
  `Includes: ${contacts.slice(0, 3).join(', ')} and ${contacts.length - 3} more`,
];

const summary = {
  lane: 'SECFIX (App import approval wording)',
  pull_request: 753,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-app-import-evidence.ts)',
  switch: 'none',
  how_the_import_is_proposed: 'the AI employee Ledger calls its App import tool (module_record_bulk_create) in the seed; the proposal waits for Ines Ward',
  video_standard: {
    slow_mo_ms: 300, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; stays on through page loads; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
  },
  checks: [],
  notes: [],
  screenshots: [],
  videos: [],
  console_errors: [],
};

// ---------- checks, captions, screenshots and the video ----------
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, clean(error?.message ?? error).slice(0, 400));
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
const shellReady = (page) => page.locator('button[title="Notifications"]:visible').first().waitFor({ timeout: 90_000 });
let shots = 0;
async function shot(page, label) {
  await shellReady(page);
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
const watch = (page) => {
  page.on('pageerror', (error) => { const t = clean(error.message).slice(0, 300); if (!summary.console_errors.includes(t)) summary.console_errors.push(t); });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = clean(message.text()).slice(0, 300);
    if (text.startsWith('Failed to load resource')) return;
    if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
  });
};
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

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').waitFor({ timeout: 120_000 });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await paintCaption(page);
  await page.locator('#login-email').fill(ines.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 120_000 });
  await shellReady(page);
  await paintCaption(page);
}

/** The approval card's detail text, opening its details first if the card keeps them closed. */
async function importDetail(page) {
  const detail = page.locator('p', { hasText: SUMMARY_LINES[1] }).first();
  if (!await detail.isVisible().catch(() => false)) {
    const card = page.locator('article, section, div', { hasText: 'Import App records' }).last();
    const toggle = card.getByRole('button', { name: /details|show|review|more/i }).first();
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
  await detail.waitFor({ timeout: 60_000 });
  return detail;
}
/** True when no element inside the detail's card is wider than the card. */
const fitsInCard = (detail) => detail.evaluate((node) => {
  let card = node;
  for (let i = 0; i < 8 && card.parentElement; i += 1) {
    card = card.parentElement;
    if (card.textContent?.includes('Import App records')) break;
  }
  const box = card.getBoundingClientRect();
  const wide = [...card.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > box.right + 1);
  return { cardWidth: Math.round(box.width), overflowing: wide.length, scroll: card.scrollWidth - card.clientWidth };
});

// ---------- the journey ----------
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const viewport = { width: 1440, height: 960 };
const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
context.setDefaultTimeout(30_000);
context.setDefaultNavigationTimeout(120_000);
const page = await context.newPage();
watch(page);

try {
  await say(page, 'Ines Ward signs in; Ledger has proposed importing 12 contacts into the Contacts App');
  await signIn(page);
  await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
  await shellReady(page);
  await paintCaption(page);

  await say(page, 'Home page: it does not call the inbox empty while the import waits, and points to the Inbox');
  const waitingLink = page.getByRole('link', { name: /approval is waiting in your Inbox|Approvals are waiting in your Inbox/ }).first();
  await check(page, 'the home page says an approval is waiting and links to the Inbox approvals', async () => {
    await waitingLink.waitFor({ timeout: 90_000 });
    const href = await waitingLink.getAttribute('href');
    assert.equal(href, '/inbox?tab=approvals');
    return clean(await waitingLink.innerText());
  });
  await check(page, 'the home page does not say the inbox is empty', async () => {
    const text = (await page.locator('main').first().innerText()).toLowerCase();
    assert.equal(text.includes(EMPTY_LINE), false);
  });
  await check(page, 'the waiting item on the home page is named "App record import", never Module', async () => {
    const attention = page.locator('[aria-label="Workspace attention"]');
    if (!await attention.isVisible().catch(() => false)) {
      summary.notes.push('the home page showed no attention chips; the chip wording is covered by apps/web/test/app-import-approval-wording.test.tsx');
      return 'no chips shown';
    }
    const text = clean(await attention.innerText());
    assert.match(text, /App record import/);
    assert.doesNotMatch(text, /module/i);
    return text.slice(0, 160);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'home-approval-waiting');

  await say(page, 'Inbox: the approval card reads "Import App records" and shows a summary, not the rows');
  await Promise.all([page.waitForURL(/\/inbox/), waitingLink.click()]);
  await shellReady(page);
  await paintCaption(page);
  let detail = null;
  await check(page, 'the Inbox card is titled "Import App records"', async () => {
    await page.getByText('Import App records').first().waitFor({ timeout: 90_000 });
  });
  await check(page, 'the card shows the App, the record count and three names with how many more', async () => {
    detail = await importDetail(page);
    const text = await detail.innerText();
    for (const line of SUMMARY_LINES) assert.ok(text.includes(line), `missing "${line}" in "${clean(text)}"`);
    return clean(text);
  });
  await check(page, 'the Inbox shows no raw row data and no Module wording for the import', async () => {
    const text = await page.locator('main').first().innerText();
    assert.equal(text.includes('"data"'), false, 'raw row JSON');
    assert.equal(text.includes(contacts[5]), false, `a fourth-and-later name (${contacts[5]}) is listed`);
    const card = page.locator('main').getByText('Import App records').first();
    assert.doesNotMatch(clean(await card.innerText()), /module/i);
  });
  await check(page, 'nothing in the card runs past its edge at desktop width', async () => {
    const fit = await fitsInCard(detail ?? await importDetail(page));
    assert.equal(fit.overflowing, 0, JSON.stringify(fit));
    assert.ok(fit.scroll <= 1, JSON.stringify(fit));
    return JSON.stringify(fit);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'inbox-import-card');

  await say(page, 'Same card at phone width: still a summary, still inside the card');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1500);
  await paintCaption(page);
  await check(page, 'nothing in the card runs past its edge at phone width', async () => {
    const fresh = await importDetail(page);
    await fresh.scrollIntoViewIfNeeded();
    const fit = await fitsInCard(fresh);
    assert.equal(fit.overflowing, 0, JSON.stringify(fit));
    assert.ok(fit.scroll <= 1, JSON.stringify(fit));
    return JSON.stringify(fit);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'inbox-import-card-phone');
} catch (error) {
  record('the journey ran to the end', false, clean(error?.message ?? error).slice(0, 400));
}

// The video is saved after its context closes and before the browser does.
const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'app-import-approval.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/app-import-approval.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
  record('video app-import-approval.webm is under 10 MB', size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  record(`video app-import-approval.webm runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s`);
}
await browser.close().catch(() => {});
summary.passed = summary.checks.filter((c) => c.pass).length;
summary.failed = summary.checks.filter((c) => !c.pass).length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`${summary.passed} passed, ${summary.failed} failed`);
process.exit(failed > 0 ? 1 : 0);
