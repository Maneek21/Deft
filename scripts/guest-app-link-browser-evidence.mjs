// Browser evidence for #764, run on GitHub Actions only
// (.github/workflows/guest-app-link-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-guest-app-link-evidence.ts).
//
// One video, one continuous take, each step named in a caption bar:
// 1. Theo Marsh, a guest of Juniper Row Studio, signs in.
// 2. He opens the Contacts App link.
// 3. He opens an App link with another name.
// 4. He opens a Contacts record link.
// 5. Ada Fenn, a member, signs in and opens the same Contacts App.
// 6. She opens the same record.
// The three guest screens must be identical. The process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_GUEST_EVIDENCE_FIXTURE;
const output = process.env.DEFT_GUEST_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_GUEST_EVIDENCE_FIXTURE and DEFT_GUEST_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { theo, ada, slug, contacts } = fixture;
const record = contacts[0];
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const OTHER_SLUG = 'field-notes';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'guest-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 60;
const CAPTION_LEAD_MS = 2500;
const HOLD_MS = 3500;

const summary = {
  lane: 'SECFIX (guest answer for App and record links)',
  pull_request: 764,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-guest-app-link-evidence.ts)',
  switch: 'none',
  guest_screens: {},
  member_screens: {},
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

const errorState = page.locator('[role="alert"]', { hasText: 'Apps could not be loaded' });
// Opens a link as the guest and returns the error state's text.
async function guestOpens(link, label) {
  await page.goto(`${base}${link}`, { waitUntil: 'domcontentloaded' });
  await errorState.first().waitFor({ timeout: 120_000 });
  await paintCaption(page);
  const text = clean(await errorState.first().innerText());
  summary.guest_screens[label] = { link, text };
  return text;
}

const appLink = `/modules/${slug}`;
const recordLink = `/modules/${slug}/contacts/${record.id}`;
try {
  await say(page, 'Theo Marsh, a guest of Juniper Row Studio, signs in');
  await signIn(theo);

  await say(page, 'Guest opens the Contacts App link');
  let appText = '';
  await check(page, 'the guest sees "Apps could not be loaded" and "App not found" on the Contacts App link', async () => {
    appText = await guestOpens(appLink, 'contacts_app');
    assert.match(appText, /Apps could not be loaded/);
    assert.match(appText, /App not found/);
    return appText;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'guest-contacts-app');

  await say(page, 'Guest opens an App link with another name');
  await check(page, 'the guest gets the identical screen on an App link with another name', async () => {
    const text = await guestOpens(`/modules/${OTHER_SLUG}`, 'other_app_link');
    assert.equal(text, appText);
    return text;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'guest-other-app-link');

  await say(page, 'Guest opens a Contacts record link');
  await check(page, 'the guest gets the identical screen on a Contacts record link', async () => {
    const text = await guestOpens(recordLink, 'contacts_record');
    assert.equal(text, appText);
    return text;
  });
  await check(page, 'no record content reaches the guest page', async () => {
    const body = await page.locator('body').innerText();
    for (const contact of contacts) assert.equal(body.includes(contact.name), false, contact.name);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'guest-contacts-record');

  await say(page, 'Ada Fenn, a member, signs in and opens the same Contacts App');
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await context.clearCookies();
  await signIn(ada);
  await page.goto(`${base}${appLink}`, { waitUntil: 'domcontentloaded' });
  await check(page, 'the member sees the Contacts App and its contacts', async () => {
    await page.getByText(record.name).first().waitFor({ timeout: 120_000 });
    await paintCaption(page);
    assert.equal(await errorState.count(), 0);
    summary.member_screens.contacts_app = { link: appLink, shows: contacts.map((c) => c.name) };
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'member-contacts-app');

  await say(page, 'Member opens the same Contacts record');
  await page.goto(`${base}${recordLink}`, { waitUntil: 'domcontentloaded' });
  await check(page, 'the member sees the Contacts record', async () => {
    await page.getByText(record.name).first().waitFor({ timeout: 120_000 });
    await paintCaption(page);
    assert.equal(await errorState.count(), 0);
    summary.member_screens.contacts_record = { link: recordLink, shows: record.name };
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'member-contacts-record');
} catch (error) {
  note('the journey ran to the end', false, clean(error?.message ?? error).slice(0, 400));
}

const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'guest-app-links.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/guest-app-links.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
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
