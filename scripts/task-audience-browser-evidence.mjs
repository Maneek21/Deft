// Browser evidence for who may change who sees a task (#747), run on GitHub
// Actions only (.github/workflows/task-audience-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-task-audience-evidence.ts).
//
// The web app has no control for a task's audience: it is set through
// PATCH /api/tasks/:id. So each audience request below is sent as the
// signed-in person, and its answer (status and the message the person gets)
// is shown on the page in a card, built from text only. What each person can
// open is shown in the app itself.
//
// Two videos, one continuous take each. Each step is named in a caption bar
// that stays on through page loads, starts after the caption has had time to
// be read, and is held on its final state:
// 1. ana-edit-keeps-it-restricted: Cora Lind (owner, creator, project lead)
//    restricts "Berth 4 crane inspection" to Ana Reyes and Dev Patel. Ana then
//    edits a custom field of the task: it stays restricted to the same two.
//    Ana tries to drop Dev from the list: refused, with the message she gets;
//    the list is unchanged.
// 2. ben-cannot-change-it: Ben Okafor, not named, does not see the restricted
//    task on the board or by its link. He tries to restrict the open task
//    "Berth 2 lighting check" to himself: refused, with the message he gets;
//    the task stays open.
// Every check and every API answer goes to summary.json; the process exits 1
// if any check failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_TASK_EVIDENCE_FIXTURE;
const output = process.env.DEFT_TASK_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_TASK_EVIDENCE_FIXTURE and DEFT_TASK_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { cora, ana, dev, ben, project, crane, lighting } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'task-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 120;
const CAPTION_LEAD_MS = 3000;
const HOLD_MS = 1500;
const REFUSAL = 'Only the task\'s creator, its project\'s lead, or an owner or admin can change who sees it';
const CREW = 'Night crew B';
const names = new Map([cora, ana, dev, ben].map((p) => [p.id, p.name]));
const namesOf = (ids) => (Array.isArray(ids) ? ids : []).map((id) => names.get(id) ?? 'someone else').join(', ');

const summary = {
  lane: 'SECFIX (who may change who sees a task)',
  pull_request: 747,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-task-audience-evidence.ts)',
  switch: 'none',
  how_audience_is_set: 'PATCH /api/tasks/:id metadata (visibility, visible_user_ids); the web app has no control for it, so the answers are shown in a card on the page',
  video_standard: {
    slow_mo_ms: 300, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; stays on through page loads; left out of the screenshots',
    answer_card: 'the API answer for the step (status and message), built from text only; kept in the screenshots',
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
// The answer card: text nodes only, never HTML.
const paintCard = ({ heading, lines, refused }) => {
  document.getElementById('evidence-card')?.remove();
  const card = document.createElement('div');
  card.id = 'evidence-card';
  card.setAttribute('aria-hidden', 'true');
  card.style.cssText = 'position:fixed;bottom:64px;right:24px;z-index:2147483646;max-width:560px;padding:14px 16px;border-radius:10px;'
    + 'background:#fff;color:#111827;box-shadow:0 8px 30px rgba(0,0,0,0.25);font:14px/1.45 system-ui,sans-serif;pointer-events:none;'
    + `border-left:6px solid ${refused ? '#dc2626' : '#16a34a'}`;
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:700;margin-bottom:6px';
  title.textContent = heading;
  card.appendChild(title);
  for (const line of lines) {
    const row = document.createElement('div');
    row.style.cssText = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;white-space:pre-wrap;word-break:break-word';
    row.textContent = line;
    card.appendChild(row);
  }
  document.body.appendChild(card);
};
const showCard = (page, card) => page.evaluate(paintCard, card);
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
// The app's layout shows only a loading splash while it reads the session,
// with no page under it. Every check of what a page shows, and every
// screenshot, waits for the loaded shell first.
const shellReady = (page) => page.locator('button[title="Notifications"]:visible').first().waitFor({ timeout: 90_000 });
let shots = 0;
async function shot(page, label) {
  await shellReady(page);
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
const taskLabel = (id) => (id === crane.id ? 'HRB-1' : id === lighting.id ? 'HRB-2' : '<task>');
function logApi(who, method, taskId, sent, answer) {
  summary.api.push({
    who, method, path: `/api/tasks/<${taskLabel(taskId)}>`,
    ...(sent ? { sent: describeMetadata(sent.metadata) } : {}),
    status: answer.status,
    ...(answer.status >= 400 ? { error: answer.body?.error ?? null, code: answer.body?.code ?? null } : {}),
    ...(answer.status < 300 && answer.body?.metadata !== undefined ? { metadata_after: describeMetadata(answer.body.metadata) } : {}),
  });
}
function describeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return metadata ?? null;
  const out = { ...metadata };
  if (Array.isArray(out.visible_user_ids)) out.visible_user_ids = namesOf(out.visible_user_ids);
  return out;
}
let coraToken = null;
async function signInByApi(who) {
  const login = await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: who.email, password: fixture.password }),
  });
  assert.equal(login.status, 200, `${who.name} signs in`);
  const token = (await login.json()).accessToken;
  assert(token, `${who.name} has a session`);
  return token;
}
async function readAsCora(taskId) {
  coraToken ??= await signInByApi(cora);
  const answer = await apiCall(coraToken, 'GET', `/api/tasks/${taskId}`);
  logApi('Cora Lind', 'GET', taskId, null, answer);
  assert.equal(answer.status, 200, 'Cora reads the task');
  return answer.body;
}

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
const closeTask = (page) => page.locator('button[aria-label="Close task"]');
async function openTask(page, task) {
  const [read] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/tasks/${task.id}`, { timeout: 120_000 }),
    page.goto(`${base}/tasks?task=${task.id}`, { waitUntil: 'domcontentloaded' }),
  ]);
  await shellReady(page);
  await paintCaption(page);
  return read.status();
}
/** Opens the project board and returns its "Showing N task(s) in Harbor Ops" line, once the board is drawn. */
async function openBoard(page) {
  await page.goto(`${base}/tasks?project=${project.id}`, { waitUntil: 'domcontentloaded' });
  await shellReady(page);
  const count = page.getByText(new RegExp(`^Showing\\s+\\d+\\s+tasks?\\s+in\\s+${project.name}$`)).first();
  await count.waitFor({ timeout: 120_000 });
  await page.getByText(lighting.title).first().waitFor({ timeout: 120_000 });
  await paintCaption(page);
  return clean(await count.innerText());
}
const sendAs = async (page, who, task, body) => {
  const token = await tokenOf(page);
  assert(token, `${who} is signed in`);
  const answer = await apiCall(token, 'PATCH', `/api/tasks/${task.id}`, body);
  logApi(who, 'PATCH', task.id, body, answer);
  return answer;
};

let exitCode = 0;
try {
  // ---- 1. Cora restricts the crane task; Ana's later field edit keeps it restricted; Ana cannot narrow it ----
  await journey('ana-edit-keeps-it-restricted', async () => {
    const { context, page, say } = await openJourney('ana-edit-keeps-it-restricted');
    try {
      await step(page, say, `Ana Reyes signs in and opens "${crane.title}", which is assigned to her`, async () => {
        await signIn(page, ana);
        const status = await openTask(page, crane);
        assert.equal(status, 200);
        await closeTask(page).first().waitFor({ timeout: 60_000 });
        await page.getByText(crane.title).first().waitFor();
      });
      await step(page, say, 'Cora Lind, the workspace owner who made the task, restricts it to Ana and Dev Patel', async () => {
        coraToken ??= await signInByApi(cora);
        const body = { metadata: { visibility: 'restricted', visible_user_ids: [ana.id, dev.id] } };
        const answer = await apiCall(coraToken, 'PATCH', `/api/tasks/${crane.id}`, body);
        logApi('Cora Lind', 'PATCH', crane.id, body, answer);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        await showCard(page, { heading: `Cora Lind restricts HRB-1: HTTP ${answer.status}`, refused: false,
          lines: [`visibility: ${answer.body.metadata?.visibility}`, `named: ${namesOf(answer.body.metadata?.visible_user_ids)}`] });
        await shot(page, 'owner-restricts-task');
        return `PATCH ${answer.status}`;
      });
      await step(page, say, `Ana sets the task's crew field to "${CREW}"`, async () => {
        const answer = await sendAs(page, 'Ana Reyes', crane, { metadata: { crew: CREW } });
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        await showCard(page, { heading: `Ana Reyes sets the crew field: HTTP ${answer.status}`, refused: false,
          lines: [`crew: ${answer.body.metadata?.crew}`, `visibility: ${answer.body.metadata?.visibility}`, `named: ${namesOf(answer.body.metadata?.visible_user_ids)}`] });
        return `PATCH ${answer.status}`;
      });
      await step(page, say, 'After her edit the task is still restricted to Ana and Dev, with her crew field', async () => {
        const task = await readAsCora(crane.id);
        assert.equal(task.metadata?.visibility, 'restricted');
        assert.deepEqual(task.metadata?.visible_user_ids, [ana.id, dev.id]);
        assert.equal(task.metadata?.crew, CREW);
        await showCard(page, { heading: 'HRB-1 as stored after Ana\'s edit', refused: false,
          lines: [`visibility: ${task.metadata.visibility}`, `named: ${namesOf(task.metadata.visible_user_ids)}`, `crew: ${task.metadata.crew}`] });
        await shot(page, 'still-restricted-after-member-edit');
        return 'restricted to Ana Reyes, Dev Patel';
      });
      await step(page, say, 'Ana tries to drop Dev from the list: refused, with the message she gets', async () => {
        const answer = await sendAs(page, 'Ana Reyes', crane, { metadata: { visible_user_ids: [ana.id] } });
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
        assert.equal(answer.body.code, 'FORBIDDEN');
        assert.equal(answer.body.error, REFUSAL);
        await showCard(page, { heading: `Ana Reyes narrows HRB-1 to herself: HTTP ${answer.status}`, refused: true,
          lines: [`message: ${answer.body.error}`, `code: ${answer.body.code}`] });
        await shot(page, 'refused-narrow');
        return `PATCH ${answer.status}: ${answer.body.error}`;
      });
      await step(page, say, 'The list still names Ana and Dev, and Ana still has the task open', async () => {
        const task = await readAsCora(crane.id);
        assert.deepEqual(task.metadata?.visible_user_ids, [ana.id, dev.id], 'unchanged');
        const status = await openTask(page, crane);
        assert.equal(status, 200);
        await closeTask(page).first().waitFor({ timeout: 60_000 });
        await showCard(page, { heading: 'HRB-1 as stored after the refusal', refused: false,
          lines: [`visibility: ${task.metadata.visibility}`, `named: ${namesOf(task.metadata.visible_user_ids)}`] });
        return 'unchanged';
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 2. Ben, not named, cannot see the restricted task or restrict another one ----
  await journey('ben-cannot-change-it', async () => {
    const { context, page, say } = await openJourney('ben-cannot-change-it');
    try {
      await step(page, say, 'Ben Okafor, a member the crane task does not name, signs in', async () => {
        await signIn(page, ben);
      });
      await step(page, say, `On the ${project.name} board he sees "${lighting.title}" but not the restricted crane task`, async () => {
        const line = await openBoard(page);
        assert.equal(line, `Showing 1 task in ${project.name}`, 'one task on his board');
        assert.equal(await page.getByText(crane.title).count(), 0, 'the restricted task is not on his board');
        await shot(page, 'ben-board-without-restricted-task');
        assert.equal(await page.getByText(crane.title).count(), 0, 'still not there when the screenshot is taken');
        return line;
      });
      await step(page, say, 'Its link does not open it for him either', async () => {
        const status = await openTask(page, crane);
        assert.equal(status, 404);
        await page.waitForTimeout(3000);
        assert.equal(await closeTask(page).count(), 0, 'no task panel');
        assert.equal(await page.getByText(crane.title).count(), 0, 'no title');
        return `the task's read answered ${status}`;
      });
      await step(page, say, `He opens "${lighting.title}", an open task he did not make`, async () => {
        const status = await openTask(page, lighting);
        assert.equal(status, 200);
        await closeTask(page).first().waitFor({ timeout: 60_000 });
      });
      await step(page, say, 'He tries to restrict it to himself: refused, with the message he gets', async () => {
        const answer = await sendAs(page, 'Ben Okafor', lighting, { metadata: { visibility: 'restricted', visible_user_ids: [ben.id] } });
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
        assert.equal(answer.body.code, 'FORBIDDEN');
        assert.equal(answer.body.error, REFUSAL);
        await showCard(page, { heading: `Ben Okafor restricts HRB-2 to himself: HTTP ${answer.status}`, refused: true,
          lines: [`message: ${answer.body.error}`, `code: ${answer.body.code}`] });
        await shot(page, 'refused-restrict');
        return `PATCH ${answer.status}: ${answer.body.error}`;
      });
      await step(page, say, `"${lighting.title}" is still open to everyone: nothing was saved`, async () => {
        const task = await readAsCora(lighting.id);
        assert.notEqual(task.metadata?.visibility, 'restricted');
        assert.equal(task.metadata?.visible_user_ids, undefined);
        const line = await openBoard(page);
        assert.equal(line, `Showing 1 task in ${project.name}`, 'his board still shows the open task');
        await showCard(page, { heading: 'HRB-2 as stored after the refusal', refused: false,
          lines: [`metadata: ${JSON.stringify(task.metadata ?? null)}`] });
        await shot(page, 'open-task-unchanged');
        return `metadata ${JSON.stringify(task.metadata ?? null)}`;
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
