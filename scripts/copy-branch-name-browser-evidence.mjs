// Browser evidence for #859, run on GitHub Actions only
// (.github/workflows/copy-branch-name-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-copy-branch-name-evidence.ts).
//
// One video, one continuous take, each step named in a caption bar:
// 1. Ines Varga, owner of Kestrel Quay Boatworks, signs in.
// 2. She opens task REF-12, "Repaint the hull before launch"; the header has Copy branch name.
// 3. Its tooltip names the branch it copies.
// 4. A click copies REF-12-repaint-the-hull-before-launch (read back from the clipboard).
// 5. A phone-width screenshot of the same header.
// The process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_BRANCH_NAME_EVIDENCE_FIXTURE;
const output = process.env.DEFT_BRANCH_NAME_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_BRANCH_NAME_EVIDENCE_FIXTURE and DEFT_BRANCH_NAME_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ines } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'branch-name-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 20;
const MAX_VIDEO_SECONDS = 60;
const CAPTION_LEAD_MS = 2500;
const HOLD_MS = 3500;

const summary = {
  lane: 'APPS (Copy branch name on the task page)',
  pull_request: 859,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-copy-branch-name-evidence.ts)',
  switch: 'none',
  copied: null,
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
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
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

const taskHref = `${base}/tasks?project=${fixture.projectId}&task=${fixture.taskId}`;
const copyButton = page.getByRole('button', { name: 'Copy branch name' });

try {
  await say(page, 'Ines Varga, owner of Kestrel Quay Boatworks, signs in');
  await signIn(ines);

  await say(page, `She opens ${fixture.taskKey}, "${fixture.taskTitle}": the header has Copy branch name`);
  await check(page, `the task header shows ${fixture.taskKey} and one Copy branch name button`, async () => {
    await page.goto(taskHref, { waitUntil: 'domcontentloaded' });
    await page.getByText(fixture.taskKey, { exact: true }).first().waitFor({ timeout: 120_000 });
    await copyButton.first().waitFor({ timeout: 120_000 });
    await paintCaption(page);
    assert.equal(await copyButton.count(), 1);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'task-header');

  await say(page, 'Its tooltip names the branch it copies');
  await check(page, `the tooltip reads "Copy branch name: ${fixture.branch}"`, async () => {
    const title = await copyButton.getAttribute('title');
    assert.equal(title, `Copy branch name: ${fixture.branch}`);
    await copyButton.hover();
    return title;
  });
  await page.waitForTimeout(HOLD_MS);

  await say(page, `A click copies ${fixture.branch}; a PR from that branch closes ${fixture.taskKey} when it merges`);
  await check(page, 'the click copies the branch name and says so', async () => {
    await page.evaluate(() => navigator.clipboard.writeText('')).catch(() => {});
    await copyButton.click();
    await page.getByRole('status').filter({ hasText: 'Branch name copied' }).first().waitFor({ timeout: 30_000 });
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    summary.copied = copied;
    assert.equal(copied, fixture.branch);
    return copied;
  });
  await shot(page, 'copied');
  await page.waitForTimeout(HOLD_MS);
} catch (error) {
  note('the journey ran to the end', false, clean(error?.message ?? error).slice(0, 400));
}

// The same header at phone width, screenshot only (outside the video).
try {
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phonePage = await phone.newPage();
  const token = await page.evaluate(() => ({ access: localStorage.getItem('deft-access-token'), refresh: localStorage.getItem('deft-refresh-token') })).catch(() => null);
  await phonePage.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  if (token?.access) {
    await phonePage.evaluate((t) => { localStorage.setItem('deft-access-token', t.access); if (t.refresh) localStorage.setItem('deft-refresh-token', t.refresh); }, token);
  }
  await check(phonePage, 'at phone width the header keeps Copy branch name on screen', async () => {
    await phonePage.goto(taskHref, { waitUntil: 'domcontentloaded' });
    const button = phonePage.getByRole('button', { name: 'Copy branch name' }).first();
    await button.waitFor({ timeout: 120_000 });
    const box = await button.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390.5, JSON.stringify(box));
    return JSON.stringify(box);
  });
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-phone-task-header.png`;
  await phonePage.screenshot({ path: path.join(output, name), fullPage: true });
  summary.screenshots.push(name);
  await phone.close();
} catch (error) {
  note('the phone screenshot was taken', false, clean(error?.message ?? error).slice(0, 400));
}

const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'copy-branch-name.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/copy-branch-name.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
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
