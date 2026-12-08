// Browser evidence for space Knowledge pages (#734), run on GitHub Actions
// only (.github/workflows/space-page-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-space-page-evidence.ts).
//
// Two videos, one continuous take each. Each step is named in a caption bar
// that stays on through page loads, starts after the caption has had time to
// be read, and is held on its final state:
// 1. ana-leaves-the-space: Ana Reyes adds a page from Harbor Planning's
//    Knowledge panel, opens it in Knowledge and edits it. Cora Lind, who made
//    the space, removes her from it. Ana's link no longer opens the page: no
//    title, body, Edit or Delete. Her read, edit and delete get 404.
// 2. ben-still-has-it: Ben Okafor, still in the space, opens the same link
//    and sees the page with Ana's edit; he edits it too, and finds it in the
//    space's Knowledge panel. Ana's refused edit changed nothing.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_SPACE_EVIDENCE_FIXTURE;
const output = process.env.DEFT_SPACE_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_SPACE_EVIDENCE_FIXTURE and DEFT_SPACE_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ana, ben, cora, space } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'space-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 120;
const CAPTION_LEAD_MS = 3000;
const HOLD_MS = 1500;

const PAGE_TITLE = 'Berth 4 dock schedule';
const FIRST_TEXT = 'Deliveries use berth 4 on Tuesdays and Fridays, 06:00 to 09:00.';
const ANA_EDIT = 'Edit by Ana before she left: Friday deliveries move to 07:00.';
const ANA_REFUSED = 'Ana after leaving: berth 4 is closed.';
const BEN_EDIT = 'Line from Ben: confirmed with the harbor office.';

const summary = {
  lane: 'SECFIX (space Knowledge pages)',
  pull_request: 734,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-space-page-evidence.ts)',
  switch: 'none',
  video_standard: {
    slow_mo_ms: 300, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; stays on through page loads; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
    closing_hold: 'none: a video ends after its last step\'s usual hold',
  },
  checks: [],
  notes: [],
  api: [],
  screenshots: [],
  videos: [],
  issues: [],
  console_errors: [],
};

// ---------- checks, captions, screenshots and videos ----------
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const note = (text) => { summary.notes.push(text); console.log(`NOTE ${text}`); };
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, clean(error?.message ?? error).slice(0, 400));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 70)}.png`), fullPage: true }).catch(() => {});
    throw error;
  }
}
async function journey(name, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`journey "${name}" stopped: ${clean(error?.message ?? error).slice(0, 300)}`);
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
const captions = new WeakMap();
const stepCounts = new WeakMap();
async function paintCaption(page) {
  const text = captions.get(page);
  if (text) await page.evaluate(showCaption, text).catch(() => {});
}
function narrator(page) {
  let number = 0;
  return async (text) => {
    number += 1;
    stepCounts.set(page, number);
    const caption = `${number}. ${text}`;
    captions.set(page, caption);
    await page.addInitScript(showCaption, caption);
    await paintCaption(page);
  };
}
async function step(page, say, title, fn) {
  await say(title);
  await page.waitForTimeout(CAPTION_LEAD_MS);
  await check(page, title, fn);
  await paintCaption(page);
  await page.waitForTimeout(HOLD_MS);
  await lookForIssuesPill(page, title);
}
let shots = 0;
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
const errors = [];
const consoleErrors = new WeakMap();
const watch = (page, label) => {
  consoleErrors.set(page, []);
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${label}: ${response.status()} ${response.url().split('?')[0]}`); });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = clean(message.text()).slice(0, 300);
    if (text.startsWith('Failed to load resource')) return;
    consoleErrors.get(page).push(text);
    if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
  });
};
/**
 * The dev build's "Issues" pill, as it reads; null when it is not showing.
 * Next 16 keeps the pill's button in the page with no issues too (nothing is
 * drawn), so it counts only when it is visible and names what it counts.
 */
async function issuesPill(page) {
  const buttons = page.locator('button[aria-label="Open issues overlay"]');
  const count = await buttons.count().catch(() => 0);
  for (let at = 0; at < count; at += 1) {
    const button = buttons.nth(at);
    if (!await button.isVisible().catch(() => false)) continue;
    const text = clean(await button.innerText().catch(() => ''));
    if (/\b(?:Issues?|Insights?)\b/.test(text)) return text;
  }
  return null;
}
const pillsSeen = new WeakMap();
async function lookForIssuesPill(page, stepTitle) {
  if (page.isClosed() || !new URL(page.url()).origin.startsWith(base)) return;
  const pill = await issuesPill(page);
  if (pill === null) return;
  const seen = pillsSeen.get(page) ?? [];
  seen.push({ step: stepTitle, pill, reported: [...new Set(consoleErrors.get(page) ?? [])] });
  pillsSeen.set(page, seen);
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

// ---------- the API, as the signed-in person ----------
const tokenOf = (page) => page.evaluate(() => localStorage.getItem('deft-access-token'));
async function apiCall(token, method, pathName, body) {
  const response = await fetch(`${apiBase}${pathName}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, body: json };
}
const logApi = (who, method, pathName, status) => summary.api.push({ who, method, path: pathName.replace(/^\/api\/wiki\/.*/, '/api/wiki/<page slug>'), status });

// ---------- the browser ----------
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext(video) {
  const viewport = { width: 1440, height: 960 };
  const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
  context.setDefaultTimeout(30_000);
  context.setDefaultNavigationTimeout(120_000);
  contexts.push({ context, video });
  return context;
}
async function finish(context, page) {
  const entry = contexts.find((c) => c.context === context);
  const video = page?.video();
  await context.close().catch(() => {});
  if (!entry?.video || !page) return;
  const seen = pillsSeen.get(page) ?? [];
  for (const one of seen) summary.issues.push({ video: `videos/${entry.video}.webm`, ...one });
  const first = seen[0];
  record(`video ${entry.video}.webm shows no "Issues" pill from the dev build, at any step`, seen.length === 0,
    first ? `"${first.pill}" at step "${first.step}"; the page had reported: ${first.reported.join(' | ').slice(0, 300) || 'nothing through console.error'}` : undefined);
  if (!video) return;
  const target = path.join(videoDir, `${entry.video}.webm`);
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: `videos/${entry.video}.webm`, megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepCounts.get(page) ?? 0 });
  record(`video ${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  record(`video ${entry.video}.webm runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds, with nothing held at the end to lengthen it`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s, ${stepCounts.get(page) ?? 0} steps`);
}
async function openJourney(video) {
  const context = await newContext(video);
  const page = await context.newPage();
  watch(page, video);
  return { context, page, say: narrator(page) };
}
async function signIn(page, who) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').waitFor({ timeout: 120_000 });
  // The form only signs in once the page has hydrated; a click before that
  // submits nothing.
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await paintCaption(page);
  await page.locator('#login-email').fill(who.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 120_000 });
  await page.locator('button[title="Notifications"]:visible').first().waitFor({ timeout: 90_000 });
  await paintCaption(page);
}
const pageHeading = (page) => page.getByRole('heading', { level: 1, name: PAGE_TITLE });
const editButton = (page) => page.getByRole('button', { name: 'Edit', exact: true });
const deleteButton = (page) => page.getByRole('button', { name: 'Delete', exact: true });
async function openKnowledgeLink(page, slug) {
  await page.goto(`${base}/knowledge?slug=${encodeURIComponent(slug)}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Back to Knowledge' }).waitFor({ timeout: 120_000 });
  await paintCaption(page);
}
async function openSpaceKnowledge(page) {
  await page.goto(`${base}/chat?space=${space.id}`, { waitUntil: 'domcontentloaded' });
  const open = page.getByRole('button', { name: 'Open knowledge panel' });
  await open.waitFor({ timeout: 120_000 });
  await paintCaption(page);
  await open.click();
  await page.getByTitle('Add entry').waitFor();
}

let exitCode = 0;
let slug = null;
try {
  // ---- 1. Ana writes a space page, edits it, and is removed from the space ----
  await journey('ana-leaves-the-space', async () => {
    const { context, page, say } = await openJourney('ana-leaves-the-space');
    try {
      await step(page, say, `Ana Reyes signs in and opens ${space.name}, a private space she is in`, async () => {
        await signIn(page, ana);
        await openSpaceKnowledge(page);
      });
      await step(page, say, `She adds "${PAGE_TITLE}" to the space's Knowledge`, async () => {
        await page.getByTitle('Add entry').click();
        await page.getByPlaceholder('Title').fill(PAGE_TITLE);
        await page.getByPlaceholder('Details...').fill(FIRST_TEXT);
        const [created] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/spaces/${space.id}/knowledge`),
          page.getByPlaceholder('Title').locator('xpath=..').getByRole('button', { name: 'Add', exact: true }).click(),
        ]);
        assert.equal(created.status(), 201);
        const entry = await created.json();
        assert.equal(entry.space_id, space.id, 'a page of the space');
        slug = entry.slug;
        assert(slug, 'the page has a link');
        await page.getByText(PAGE_TITLE).first().waitFor();
        await shot(page, 'ana-adds-space-page');
        return `space page created in ${space.name}`;
      });
      await step(page, say, 'She opens the page from its Knowledge link', async () => {
        await openKnowledgeLink(page, slug);
        await pageHeading(page).waitFor({ timeout: 60_000 });
        await page.getByText(FIRST_TEXT).waitFor();
        await editButton(page).waitFor();
      });
      await step(page, say, 'She edits it and saves', async () => {
        await editButton(page).click();
        const content = page.locator('textarea[rows="12"]');
        await content.waitFor();
        await content.fill(`${FIRST_TEXT}\n\n${ANA_EDIT}`);
        assert.equal(await page.locator('textarea[rows="12"]').count(), 1, 'one content editor');
        const [saved] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.startsWith('/api/wiki/')),
          page.getByRole('button', { name: 'Save' }).click(),
        ]);
        assert.equal(saved.status(), 200);
        await page.getByText(ANA_EDIT).waitFor();
        await shot(page, 'ana-edits-space-page');
      });
      await step(page, say, `Cora Lind, who made ${space.name}, removes Ana from the space`, async () => {
        const login = await fetch(`${apiBase}/api/auth/login`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: cora.email, password: fixture.password }),
        });
        assert.equal(login.status, 200);
        const coraToken = (await login.json()).accessToken;
        assert(coraToken, 'Cora is signed in');
        const removed = await apiCall(coraToken, 'DELETE', `/api/spaces/${space.id}/members/${ana.id}`);
        logApi('Cora Lind', 'DELETE', `/api/spaces/<space>/members/<Ana>`, removed.status);
        assert.equal(removed.status, 200);
        return 'Ana is no longer a member';
      });
      await step(page, say, 'Ana opens her link again: the page does not open, and there is no Edit or Delete', async () => {
        const [read] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/wiki/${slug}`),
          openKnowledgeLink(page, slug),
        ]);
        assert.equal(read.status(), 404);
        await page.waitForTimeout(3000);
        assert.equal(await pageHeading(page).count(), 0, 'no title');
        assert.equal(await page.getByText(ANA_EDIT).count(), 0, 'no body');
        assert.equal(await editButton(page).count(), 0, 'no Edit');
        assert.equal(await deleteButton(page).count(), 0, 'no Delete');
        await shot(page, 'ana-link-after-removal');
        return `the page's read answered ${read.status()}`;
      });
      await step(page, say, 'Her read, edit and delete of the page all get not-found', async () => {
        const token = await tokenOf(page);
        assert(token, 'Ana is still signed in');
        const results = [];
        for (const [method, body] of [['GET'], ['PATCH', { content: ANA_REFUSED }], ['DELETE']]) {
          const answer = await apiCall(token, method, `/api/wiki/${slug}`, body);
          logApi('Ana Reyes', method, `/api/wiki/${slug}`, answer.status);
          assert.equal(answer.status, 404, `${method} answered ${answer.status}`);
          results.push(`${method} ${answer.status}`);
        }
        return results.join(', ');
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 2. Ben, still in the space, has the page with Ana's edit ----
  await journey('ben-still-has-it', async () => {
    assert(slug, 'the first journey made the page');
    const { context, page, say } = await openJourney('ben-still-has-it');
    try {
      await step(page, say, `Ben Okafor, still in ${space.name}, signs in`, async () => {
        await signIn(page, ben);
      });
      await step(page, say, 'He opens the same Knowledge link: the page is there, with Ana\'s edit', async () => {
        await openKnowledgeLink(page, slug);
        await pageHeading(page).waitFor({ timeout: 60_000 });
        await page.getByText(ANA_EDIT).waitFor();
        assert.equal(await page.getByText(ANA_REFUSED).count(), 0, 'nothing from Ana\'s refused edit');
        await editButton(page).waitFor();
        await shot(page, 'ben-sees-page-with-ana-edit');
      });
      await step(page, say, 'He can still edit it: he adds a line and saves', async () => {
        await editButton(page).click();
        const content = page.locator('textarea[rows="12"]');
        await content.waitFor();
        await content.fill(`${FIRST_TEXT}\n\n${ANA_EDIT}\n\n${BEN_EDIT}`);
        const [saved] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.startsWith('/api/wiki/')),
          page.getByRole('button', { name: 'Save' }).click(),
        ]);
        assert.equal(saved.status(), 200);
        await page.getByText(BEN_EDIT).waitFor();
      });
      await step(page, say, `The page is in ${space.name}'s Knowledge panel`, async () => {
        await openSpaceKnowledge(page);
        await page.getByText(PAGE_TITLE).first().waitFor({ timeout: 60_000 });
        await shot(page, 'ben-space-knowledge-panel');
      });
      await step(page, say, 'The page holds Ana\'s edit and Ben\'s line, and nothing from her refused edit; it was not deleted', async () => {
        const token = await tokenOf(page);
        const answer = await apiCall(token, 'GET', `/api/wiki/${slug}`);
        logApi('Ben Okafor', 'GET', `/api/wiki/${slug}`, answer.status);
        assert.equal(answer.status, 200);
        assert(answer.body.content.includes(ANA_EDIT), 'Ana\'s edit');
        assert(answer.body.content.includes(BEN_EDIT), 'Ben\'s line');
        assert(!answer.body.content.includes(ANA_REFUSED), 'nothing from the refused edit');
        return `GET ${answer.status}, version ${answer.body.version}`;
      });
    } finally {
      await finish(context, page);
    }
  });

  record('no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  summary.passed = summary.checks.filter((c) => c.pass).length;
  summary.failed = summary.checks.filter((c) => !c.pass).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`${summary.passed} passed, ${summary.failed} failed`);
}
if (failed > 0 || exitCode !== 0) process.exit(1);
