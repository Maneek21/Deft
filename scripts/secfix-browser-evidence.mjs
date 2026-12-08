// Browser evidence for lane SECFIX (#713), run on GitHub Actions only
// (.github/workflows/secfix-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-secfix-evidence.ts.
//
// Seven videos, one continuous take per journey from sign-in. Each step is
// named in a caption bar that stays on through page loads, starts after the
// caption has had time to be read, and is held on its final state:
// 1. task-rules-owner: an owner creates, pauses, resumes and deletes a rule.
// 2. task-rules-member-refused: a member reads the rules and is offered no
//    write control (the page says who can change them); the API refuses their
//    create, change and delete (403) and the owner's rule is unchanged. A
//    guest is sent no rules and offered no control.
// 3. note-to-wiki-requester: the requester's card names the document, and
//    their approval publishes it.
// 4. note-to-wiki-stand-in-refused: an admin standing in for an agent cannot
//    open the document; the card shows no title, Approve is refused with the
//    whole reason on the card, the card stays pending, and Dismiss works.
// 5. note-to-wiki-stand-in-approves: the admin can open the other document,
//    and their approval publishes it; an admin may also write task rules.
// 6. inbox-mention-desktop and 7. inbox-mention-phone (390x844): a mention
//    reads as a name in the Inbox and in the Needs you panel, never as
//    [[deft:...]]; a guest is told only what the chat would tell them. The
//    dashboard's Unread card reads the same way for both readers.
// Plus the direct path (every card was queued, nothing published) and dark
// mode once. The lane has no switch. Every check goes to summary.json; the
// process exits 1 if any check failed.
//
// The app runs as a dev build, whose "Issues" pill shows when a page reports
// an error (React's warnings among them). Each video is checked for the pill
// after every step; one that shows fails its video's check, and summary.json
// names what the page reported (issues, console_errors).
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_SECFIX_EVIDENCE_FIXTURE;
const output = process.env.DEFT_SECFIX_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_SECFIX_EVIDENCE_FIXTURE and DEFT_SECFIX_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const people = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'secfix-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 120;
/** How long a step's caption shows before the step starts: time to read it. */
const CAPTION_LEAD_MS = 2500;
/** How long a step's final state stays on screen. The last step gets no more than this. */
const HOLD_MS = 1500;

const summary = {
  lane: 'SECFIX',
  pull_request: 713,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-secfix-evidence.ts)',
  switch: 'none',
  video_standard: {
    slow_mo_ms: 300, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; stays on through page loads; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
    closing_hold: 'none: a video ends after its last step\'s usual hold',
  },
  checks: [],
  notes: [],
  screenshots: [],
  videos: [],
  /** Each time the dev build's "Issues" pill was seen: the video, the step and what the page had reported. */
  issues: [],
  /** What the pages' scripts reported with console.error, each text once. */
  console_errors: [],
};

// ---------- the texts the product shows ----------
const CARD_TITLE = 'Publish to Knowledge for the whole workspace';
const CARD_READERS = 'Everyone in the workspace can read it, including guests and agents.';
const STAND_IN_RULE = 'If you are approving this for an agent or for someone else, you can publish it only if you can open the document yourself.';
const REFUSAL = 'That document cannot be published to Knowledge. You can publish a document you created, or one in a drive open to the whole workspace.';
const NO_ACCESS = 'You don\'t have access to this document';
const NOTHING_WAITING = 'Nothing is waiting on you.';
const RULE_REFUSAL = { error: 'Owner or admin role required', code: 'FORBIDDEN' };
const RULE_REASON = 'Only workspace owners and admins can create, change or delete task rules.';
const CHAT_NAME = 'Studio floor';
const MENTION_TITLE = `${people.odette.name} mentioned you`;
const MENTION_FOR_MEMBER = `Ping @${people.anton.name} and @${people.mira.name} about @${fixture.taskLabel} before Friday.`;
const MENTION_FOR_GUEST = `Ping @Person and @${people.mira.name} about @Task before Friday.`;
const RAW_TOKEN = '[[deft:';
const NO_RULES = 'No task rules yet.';
const STORED_TITLE_FIELD = 'resolved_note_title';
const RULES = { keep: 'Thank the team when work is done', drop: 'Flag cancelled work for the lead', member: 'Skip the review step', admin: 'Tell the lead when work is reviewed' };
/** How much of a chat's last message the API sends for the dashboard's Unread card. */
const UNREAD_PREVIEW_LENGTH = 80;

// ---------- checks, captions, screenshots and videos ----------
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const note = (text) => { summary.notes.push(text); console.log(`NOTE ${text}`); };
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
/** Runs one asserted step; a failure is recorded (with a screenshot) and its journey stops. */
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
/** One journey: a failed check stops it, and the next journey still runs. */
async function journey(name, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`journey "${name}" stopped: ${clean(error?.message ?? error).slice(0, 300)}`);
  }
}

// The caption bar: a fixed strip at the foot of the page naming the step. It
// takes no clicks and is left out of the screenshots and of the page's text
// as the checks read it. Runs in the page: now (page.evaluate), and at the
// start of every page the tab loads next (an init script), so the caption is
// there while a page loads.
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
/** Paints the caption on the page as it stands (again after the app has drawn itself). */
async function paintCaption(page) {
  const text = captions.get(page);
  if (text) await page.evaluate(showCaption, text).catch(() => {});
}
/** Numbers the steps of one journey: "1. ...", "2. ...". Silent when the journey has no video. */
function narrator(page, on) {
  let number = 0;
  return async (text) => {
    if (!on) return;
    number += 1;
    stepCounts.set(page, number);
    const caption = `${number}. ${text}`;
    captions.set(page, caption);
    await page.addInitScript(showCaption, caption);
    await paintCaption(page);
  };
}
/** One step of a journey: its caption shows, then the step runs and is checked, then its final state is held. */
async function step(page, say, title, name, fn) {
  await say(title);
  await page.waitForTimeout(CAPTION_LEAD_MS);
  await check(page, name, fn);
  await page.waitForTimeout(HOLD_MS);
  await lookForIssuesPill(page, title);
}
let shots = 0;
/** A numbered full-page screenshot. The caption bar is left out of it (and stays in the video). */
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
/** Brings what the step is about to the middle of the screen, clear of the caption bar. */
const center = (locator) => locator.evaluate((element) => element.scrollIntoView({ block: 'center' }));
/** Waits until `locator` matches `wanted` elements. */
async function waitForCount(locator, wanted, what) {
  const deadline = Date.now() + 20_000;
  let count = await locator.count();
  while (count !== wanted && Date.now() < deadline) {
    await locator.page().waitForTimeout(400);
    count = await locator.count();
  }
  assert.equal(count, wanted, what);
}
const errors = [];
/**
 * What each page's scripts reported with console.error, by person: React's
 * warnings are among them, and the dev build counts them in its "Issues"
 * pill. A refused or missing request that the browser logs by itself is not a
 * report from the page and is left out.
 */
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
 * The dev build's "Issues" pill (Next's indicator, in its own open shadow
 * root), as it reads; null when it is not showing. Next 16 keeps the pill's
 * button in the page with no issues too (its count reads "-10" and nothing is
 * drawn), so the pill counts only when it is visible and names what it
 * counts: "1 Issue", "3 Issues", "1 Insight".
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
/** Looks for the pill after a step; what was seen is reported when the journey's video is kept (finish). */
async function lookForIssuesPill(page, stepTitle) {
  if (page.isClosed()) return;
  const pill = await issuesPill(page);
  if (pill === null) return;
  const seen = pillsSeen.get(page) ?? [];
  seen.push({ step: stepTitle, pill, reported: [...new Set(consoleErrors.get(page) ?? [])] });
  pillsSeen.set(page, seen);
}

/** The length of a WebM file in seconds: the header's Duration, else the start of its last cluster. */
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

// slowMo: every browser action waits 300 ms, so a person can follow the videos.
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext({ theme = 'light', phone = false, video = null } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}),
    ...(video ? { recordVideo: { dir: rawVideoDir, size: viewport } } : {}),
  });
  context.setDefaultTimeout(30_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch {} }, theme);
  contexts.push({ context, video });
  return context;
}
/**
 * Closes a context and keeps its video under a plain name, with its size and
 * length checked. The video ends where the journey ends: nothing is held at
 * the end to make it longer, so a journey that stops early gives a short
 * video and fails the length check.
 */
async function finish(context, page) {
  const entry = contexts.find((c) => c.context === context);
  const video = page?.video();
  await context.close().catch(() => {});
  if (entry?.video && page) {
    const seen = pillsSeen.get(page) ?? [];
    for (const one of seen) summary.issues.push({ video: `videos/${entry.video}.webm`, ...one });
    const first = seen[0];
    record(`video ${entry.video}.webm shows no "Issues" pill from the dev build, at any step`, seen.length === 0,
      first ? `"${first.pill}" at step "${first.step}"; the page had reported: ${first.reported.join(' | ').slice(0, 300) || 'nothing through console.error'}` : undefined);
  }
  if (entry?.video && video) {
    const target = path.join(videoDir, `${entry.video}.webm`);
    await video.saveAs(target);
    await video.delete().catch(() => {});
    const size = (await stat(target)).size;
    const seconds = await webmSeconds(target);
    summary.videos.push({
      file: `videos/${entry.video}.webm`, megabytes: Number((size / 1024 / 1024).toFixed(2)),
      seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepCounts.get(page) ?? 0,
    });
    record(`video ${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
    record(`video ${entry.video}.webm runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds, with nothing held at the end to lengthen it`,
      seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
      seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s, ${stepCounts.get(page) ?? 0} steps`);
  }
}
/** Signs in, and waits for the app to draw the page it lands on. */
async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await paintCaption(page);
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
  await page.locator('button[title="Notifications"]:visible').first().waitFor({ timeout: 90_000 });
  await paintCaption(page);
}
/** Ends the session on this page, so the next person can sign in on it. */
async function signOut(context, page) {
  await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} });
  await context.clearCookies();
}
const who = (key) => `${people[key].name} (${people[key].role})`;
/** A page for one made-up person. Signing in is the first step of every journey, so each video starts there. */
async function openAs(key, { journey: label, ...options } = {}) {
  const context = await newContext(options);
  const page = await context.newPage();
  watch(page, key);
  const say = narrator(page, Boolean(options.video));
  try {
    await step(page, say, `${who(key)} signs in`, `${who(key)} signs in (${label ?? options.video})`, () => signIn(page, people[key].email));
  } catch (error) {
    await finish(context, page);
    throw error;
  }
  return { context, page, say };
}
/** A request to the API as the person signed in on this page. */
const apiCall = (page, method, pathname, body) => page.evaluate(async ({ api, method, pathname, body, raw }) => {
  const response = await fetch(`${api}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token')}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, json, hasRawToken: text.includes(raw) };
}, { api: apiBase, method, pathname, body, raw: RAW_TOKEN });
/** Clicks, and reads the answer the page's own request got. */
async function clickAndRead(page, locator, method, pathname) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === pathname, { timeout: 60_000 }),
    locator.click(),
  ]);
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status(), json };
}
/** The page's text, without the caption bar. */
const pageText = async (page) => clean(await page.evaluate(() => {
  const bar = document.getElementById('evidence-caption');
  const shown = bar ? bar.style.display : '';
  if (bar) bar.style.display = 'none';
  const text = document.body.innerText;
  if (bar) bar.style.display = shown;
  return text;
}));
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const slugOf = (title) => title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
const wikiPath = (title) => `/api/wiki/${slugOf(title)}`;
/**
 * Opens a page of the app the way a person would: by its link in the side bar
 * when one is showing (no full reload), else by its address.
 */
async function visit(page, pathname) {
  const wide = (page.viewportSize()?.width ?? 0) >= 1024;
  const link = page.locator(`a[href="${pathname}"]:visible`).first();
  if (wide && await link.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await link.click();
  else await page.goto(`${base}${pathname}`, { waitUntil: 'domcontentloaded' });
}

// ---------- task rules ----------
const ruleBody = (name) => ({
  name, trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' },
  action_type: 'add_comment', action_config: { kind: 'add_comment', template: 'Made-up comment.' }, is_active: true,
});
async function openRules(page) {
  await page.goto(`${base}/settings/workflows`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { level: 1, name: 'Task rules' }).waitFor({ timeout: 90_000 });
  await page.locator('svg.animate-spin').first().waitFor({ state: 'detached', timeout: 60_000 }).catch(() => {});
  await paintCaption(page);
}
const ruleRow = (page, name) => page.locator('div.p-3.rounded-lg.justify-between').filter({ hasText: name });
async function fillRule(page, { name, status, comment }) {
  await page.getByRole('button', { name: 'New task rule' }).click();
  await page.getByPlaceholder('e.g. Mark shipped on done').fill(name);
  if (status) await page.locator('select:has(option[value="in_review"])').first().selectOption(status);
  await page.getByRole('checkbox', { name: 'Add a comment' }).check();
  await page.getByPlaceholder('Comment text...').fill(comment);
}
/** Create, change and delete through the API are each refused, with the one answer when `exact`. */
async function ruleWritesRefused(page, ruleId, exact) {
  const answers = [
    await apiCall(page, 'POST', '/api/workflows', ruleBody(RULES.member)),
    await apiCall(page, 'PATCH', `/api/workflows/${ruleId}`, { is_active: false }),
    await apiCall(page, 'DELETE', `/api/workflows/${ruleId}`),
  ];
  for (const answer of answers) {
    assert.equal(answer.status, 403, JSON.stringify(answer.json));
    if (exact) assert.deepEqual(answer.json, RULE_REFUSAL);
  }
}

// ---------- the Inbox, documents, Knowledge and the dashboard ----------
async function openInbox(page, { reload = false } = {}) {
  if (reload) await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  else await visit(page, '/inbox');
  await page.getByRole('tab', { name: /Needs you/ }).waitFor({ timeout: 90_000 });
  await paintCaption(page);
}
const cards = (page) => page.locator('div[class*="max-w-[460px]"]').filter({ hasText: CARD_TITLE });
/** The card whose chip names this Knowledge page type. */
const cardOfType = (page, type) => cards(page).filter({ has: page.locator('span.truncate', { hasText: new RegExp(`^${type}$`) }) });
const approvePath = (actionId) => `/api/agent/actions/${actionId}/approve`;
const rejectPath = (actionId) => `/api/agent/actions/${actionId}/reject`;
/** A card's own request has finished: its "Approving ...", "Rejecting ..." or "Executing ..." row is gone. */
const settled = (page) => page.getByText(/^(Approving|Rejecting|Executing) /).first().waitFor({ state: 'hidden', timeout: 60_000 });
/**
 * The action stands where it should: pending, approved or rejected. Read from
 * the reader's recent actions; if the action is not listed there, from whether
 * it is still in their pending list.
 */
async function assertActionStatus(page, actionId, expected) {
  const recent = await apiCall(page, 'GET', '/api/agent/actions/recent?limit=50');
  assert.equal(recent.status, 200, JSON.stringify(recent.json));
  const row = recent.json.actions.find((action) => action.id === actionId);
  if (row) {
    assert.equal(row.approval_status, expected, 'the action\'s status');
    return;
  }
  const pending = await apiCall(page, 'GET', '/api/agent/actions/pending');
  assert.equal(pending.status, 200, JSON.stringify(pending.json));
  const listed = pending.json.actions.some((action) => action.id === actionId);
  assert.equal(listed, expected === 'pending', `the action is ${listed ? '' : 'not '}in the pending list`);
  const said = 'An action\'s status was read from the pending list, because the reader\'s recent actions did not list it.';
  if (!summary.notes.includes(said)) note(said);
}
async function openKnowledgeList(page) {
  await visit(page, '/knowledge');
  await page.locator('input[placeholder="Search wiki..."], input[placeholder="Ask what the workspace knows..."]').first().waitFor({ timeout: 90_000 });
  await paintCaption(page);
}
/** Opens a Knowledge page: from the list when the page is listed there, else by its address. */
async function openKnowledgePage(page, title, words) {
  const address = `${base}/knowledge?slug=${encodeURIComponent(slugOf(title))}`;
  const listed = page.getByText(title, { exact: true }).first();
  const content = page.getByText(words).first();
  if (await listed.isVisible().catch(() => false)) {
    await listed.click();
    if (!(await content.waitFor({ timeout: 8000 }).then(() => true, () => false))) await page.goto(address, { waitUntil: 'domcontentloaded' });
  } else {
    await page.goto(address, { waitUntil: 'domcontentloaded' });
  }
  await page.getByText(title, { exact: true }).first().waitFor({ timeout: 90_000 });
  await content.waitFor();
  await paintCaption(page);
}
const openDocument = (page, documentId) => page.goto(`${base}/d/${encodeURIComponent(documentId)}`, { waitUntil: 'domcontentloaded' });
/** The preview under the mention's row, inside `scope` (the page or the panel). */
async function mentionPreview(scope) {
  const row = scope.getByRole('link').filter({ hasText: MENTION_TITLE }).first();
  await row.waitFor({ timeout: 60_000 });
  return clean(await row.locator('p.line-clamp-2').first().textContent());
}
async function openNeedsYouPanel(page) {
  await page.locator('button[title="Notifications"]:visible').first().click();
  const panel = page.getByRole('dialog', { name: 'Needs your attention' });
  await panel.waitFor();
  return panel;
}
/**
 * The dashboard's Unread card for one reader: the chat's last message reads
 * as the names this reader may be told (a guest reads "@Person" for someone
 * they share no chat with), never as the stored token, on the card and in
 * what the API sent for it.
 */
async function unreadCardStep(page, say, { key, label }) {
  const first = people[key].name.split(' ')[0];
  const guest = key === 'greta';
  const expected = guest ? MENTION_FOR_GUEST : MENTION_FOR_MEMBER;
  await step(page, say, `${first}'s dashboard: the Unread card previews "${CHAT_NAME}" with ${guest ? '"@Person" for the admin she cannot see' : 'names'}, not stored tokens`,
    `dashboard Unread card, ${label}, ${people[key].role}: the preview reads as ${guest ? '"@Person" and the name she may see' : 'names'}, with no raw token`, async () => {
      if (!new URL(page.url()).pathname.startsWith('/dashboard')) await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
      // Each row links to its chat (/chat?space=<id> since release 164).
      const row = page.locator('a[href^="/chat"]').filter({ hasText: CHAT_NAME }).first();
      await row.waitFor({ timeout: 90_000 });
      await center(row);
      await paintCaption(page);
      const preview = clean(await row.locator(':scope > div > div').nth(1).textContent());
      const by = `${people.odette.name.split(' ')[0]}: `;
      assert(preview.startsWith(`${by}Ping `), `the preview reads "${preview}"`);
      assert(!preview.includes('[[') && !preview.includes('deft:'), `nothing of a stored token in "${preview}"`);
      const shown = preview.slice(by.length).replace(/(\.\.\.|…)$/, '').trimEnd();
      assert(shown.length >= 20 && expected.startsWith(shown), `the preview reads "${preview}", not the start of "${expected}"`);
      assert(shown.includes(`@${people.mira.name}`), `"@${people.mira.name}" is named`);
      if (guest) {
        assert(shown.includes('@Person'), 'the admin reads as "@Person"');
        assert(!preview.includes(people.anton.name), 'the admin is not named');
      } else {
        assert(shown.includes(`@${people.anton.name}`), `"@${people.anton.name}" is named`);
      }
      // What the API sent for the card: display text, cut after naming.
      const dashboard = await apiCall(page, 'GET', '/api/dashboard');
      assert.equal(dashboard.status, 200, JSON.stringify(dashboard.json));
      const sent = dashboard.json.unread_spaces.map((space) => String(space.last_message ?? ''));
      assert(sent.some((text) => expected.startsWith(text) && text.length >= 20), `the API sent ${JSON.stringify(sent)}`);
      for (const text of sent) {
        assert(!text.includes('[[') && !text.includes('deft:'), `the API sent a stored token: "${text}"`);
        assert(text.length <= UNREAD_PREVIEW_LENGTH, `the API sent ${text.length} characters`);
      }
      assert(!(await pageText(page)).includes(RAW_TOKEN), 'no [[deft: anywhere on the dashboard');
      await shot(page, `dashboard-unread-${label}-${people[key].role}`);
      return `reads "${preview}"`;
    });
}
/** The Inbox and the Needs you panel for one reader, as steps of a video. `label` names the screen size. */
async function mentionSteps(page, say, { reader, key, expected, label, phone }) {
  const first = reader.split(' ')[0];
  await step(page, say, `${first} opens the Inbox: the mention of two people and a task reads as ${key === 'greta' ? 'kinds for what a guest may not see' : 'names'}`,
    `mention, ${label} Inbox, ${people[key].role}: the preview reads "${expected}", with no raw token`, async () => {
      await openInbox(page);
      assert.equal(await mentionPreview(page), expected);
      const text = await pageText(page);
      assert(!text.includes(RAW_TOKEN), 'no [[deft: on the page');
      if (key === 'greta') {
        assert(!text.includes(people.anton.name), 'the admin, who shares no chat with the guest, is not named');
        assert(!text.includes('Renew the studio lease'), 'the task is not named');
      }
      if (phone) assert(await noSideScroll(page), 'no side scroll');
      await shot(page, `mention-inbox-${label}-${people[key].role}`);
    });
  await step(page, say, `${first} opens the bell: the Needs you panel reads the same`,
    `mention, ${label} Needs you panel, ${people[key].role}: the preview reads the same, with no raw token`, async () => {
      const panel = await openNeedsYouPanel(page);
      assert.equal(await mentionPreview(panel), expected);
      assert(!(await pageText(page)).includes(RAW_TOKEN), 'no [[deft: on the page');
      await shot(page, `mention-panel-${label}-${people[key].role}`);
    });
}
/** The mention journey for one screen size: the member, then the guest signs in on the same page. */
async function mentionJourney({ label, phone, video }) {
  const { context, page, say } = await openAs('mira', { phone, video });
  try {
    await unreadCardStep(page, say, { key: 'mira', label });
    await mentionSteps(page, say, { reader: who('mira'), key: 'mira', expected: MENTION_FOR_MEMBER, label, phone });
    if (!phone) {
      await step(page, say, 'The API answers with the same names, and no raw token',
        'mention, API: /api/attention and the older /api/inbox answer with names, never a raw token', async () => {
          const attention = await apiCall(page, 'GET', '/api/attention?limit=100');
          assert.equal(attention.status, 200);
          assert.equal(attention.hasRawToken, false, '/api/attention holds no [[deft:');
          assert.equal(attention.json.items.find((candidate) => candidate.title === MENTION_TITLE)?.body, MENTION_FOR_MEMBER);
          const inbox = await apiCall(page, 'GET', '/api/inbox');
          assert.equal(inbox.status, 200);
          assert.equal(inbox.hasRawToken, false, '/api/inbox holds no [[deft:');
        });
    }
    await step(page, say, `${who('greta')} signs in: she shares no chat with ${people.anton.name} and cannot see the task`,
      `Greta Wren (guest) signs in (${label})`, async () => {
        await signOut(context, page);
        await signIn(page, people.greta.email);
      });
    await unreadCardStep(page, say, { key: 'greta', label });
    await mentionSteps(page, say, { reader: who('greta'), key: 'greta', expected: MENTION_FOR_GUEST, label, phone });
    if (!phone) {
      await step(page, say, 'A guest\'s task rule writes are refused too (403)',
        'rules, guest: create, change and delete are refused by the API (403)', () => ruleWritesRefused(page, state.keepRuleId, false));
    }
  } finally {
    await finish(context, page);
  }
}

const state = {};
let exitCode = 0;
try {
  // ---- 1. Task rules: the owner, on the page ----
  await journey('task rules: owner', async () => {
    const { context, page, say } = await openAs('odette', { video: 'task-rules-owner' });
    try {
      await step(page, say, 'The owner opens Task rules: none yet, and New task rule is offered',
        'rules, owner: the page offers New task rule', async () => {
          await openRules(page);
          await page.getByText('No task rules yet.').waitFor();
          await page.getByRole('button', { name: 'New task rule' }).waitFor();
          await shot(page, 'rules-owner-empty');
        });
      await step(page, say, 'She fills in a rule: when a task is done, add a comment',
        'rules, owner: the form takes a name, a trigger and an action', async () => {
          await fillRule(page, { name: RULES.keep, comment: 'Done. Thank you, everyone.' });
          await shot(page, 'rules-owner-new-rule');
        });
      await step(page, say, 'Create task rule: the rule is saved and listed',
        'rules, owner: creates a rule on the page (201)', async () => {
          const made = await clickAndRead(page, page.getByRole('button', { name: 'Create task rule' }), 'POST', '/api/workflows');
          assert.equal(made.status, 201, JSON.stringify(made.json));
          state.keepRuleId = made.json.id;
          await ruleRow(page, RULES.keep).waitFor();
        });
      await step(page, say, 'A second rule, for cancelled work',
        'rules, owner: creates a second rule (201)', async () => {
          await fillRule(page, { name: RULES.drop, status: 'cancelled', comment: 'Cancelled. Lead, please take a look.' });
          const made = await clickAndRead(page, page.getByRole('button', { name: 'Create task rule' }), 'POST', '/api/workflows');
          assert.equal(made.status, 201, JSON.stringify(made.json));
          state.dropRuleId = made.json.id;
          await ruleRow(page, RULES.drop).waitFor();
          await shot(page, 'rules-owner-two-rules');
        });
      await step(page, say, 'She pauses the second rule: Active becomes Paused',
        'rules, owner: pauses a rule on the page (200)', async () => {
          const row = ruleRow(page, RULES.drop);
          const paused = await clickAndRead(page, row.getByRole('button', { name: 'Active', exact: true }), 'PATCH', `/api/workflows/${state.dropRuleId}`);
          assert.equal(paused.status, 200, JSON.stringify(paused.json));
          await row.getByRole('button', { name: 'Paused', exact: true }).waitFor();
          await shot(page, 'rules-owner-paused');
        });
      await step(page, say, 'She turns it on again: Paused becomes Active',
        'rules, owner: resumes a rule on the page (200)', async () => {
          const row = ruleRow(page, RULES.drop);
          const resumed = await clickAndRead(page, row.getByRole('button', { name: 'Paused', exact: true }), 'PATCH', `/api/workflows/${state.dropRuleId}`);
          assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
          await row.getByRole('button', { name: 'Active', exact: true }).waitFor();
        });
      await step(page, say, 'She deletes the second rule: only the first is left',
        'rules, owner: deletes a rule on the page (200)', async () => {
          const row = ruleRow(page, RULES.drop);
          page.once('dialog', (dialog) => { void dialog.accept(); });
          const deleted = await clickAndRead(page, row.getByTitle('Delete'), 'DELETE', `/api/workflows/${state.dropRuleId}`);
          assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
          await row.waitFor({ state: 'detached' });
          await ruleRow(page, RULES.keep).waitFor();
          await shot(page, 'rules-owner-after-delete');
        });
      await step(page, say, 'After a reload the first rule is still there, and Active',
        'rules, owner: the saved rule is there after a reload, and the deleted one is not', async () => {
          await openRules(page);
          await ruleRow(page, RULES.keep).getByRole('button', { name: 'Active', exact: true }).waitFor();
          assert.equal(await ruleRow(page, RULES.drop).count(), 0, 'the deleted rule is not listed');
          const list = await apiCall(page, 'GET', '/api/workflows');
          assert.deepEqual(list.json.map((rule) => [rule.id, rule.is_active]), [[state.keepRuleId, true]]);
          await shot(page, 'rules-owner-after-reload');
        });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 2. Task rules: a member reads them and is offered no write control; a guest is sent none ----
  await journey('task rules: member', async () => {
    const { context, page, say } = await openAs('mira', { video: 'task-rules-member-refused' });
    try {
      const row = ruleRow(page, RULES.keep);
      await step(page, say, 'A member opens Task rules and still reads the owner\'s rule',
        'rules, member: still reads the rules', async () => {
          await openRules(page);
          await row.waitFor();
        });
      await step(page, say, 'No New task rule and no form: the page says who can change task rules',
        'rules, member: no New task rule and no form, and the page says who can change the rules', async () => {
          await page.getByText(RULE_REASON, { exact: true }).waitFor();
          assert.equal(await page.getByRole('button', { name: 'New task rule' }).count(), 0, 'no New task rule');
          assert.equal(await page.getByPlaceholder('e.g. Mark shipped on done').count(), 0, 'no form');
          await shot(page, 'rules-member-controls-hidden');
        });
      await step(page, say, 'The rule reads Active as plain text: no Active or Paused button, and no Delete',
        'rules, member: the rule\'s state is plain text, with no Active or Paused button and no Delete', async () => {
          await center(row);
          await row.getByText('Active', { exact: true }).waitFor();
          assert.equal(await row.getByRole('button').count(), 0, 'no button on the rule');
          assert.equal(await page.getByRole('button', { name: /^(Active|Paused)$/ }).count(), 0, 'no Active or Paused button');
          assert.equal(await page.getByTitle('Delete').count(), 0, 'no Delete');
        });
      await step(page, say, 'A member may still read the rule and its runs (200)',
        'rules, member: the rules and a rule\'s runs are still read through the API (200)', async () => {
          const list = await apiCall(page, 'GET', '/api/workflows');
          assert.equal(list.status, 200, JSON.stringify(list.json));
          assert.deepEqual(list.json.map((rule) => rule.id), [state.keepRuleId]);
          const runs = await apiCall(page, 'GET', `/api/workflows/${state.keepRuleId}/runs`);
          assert.equal(runs.status, 200, JSON.stringify(runs.json));
        });
      await step(page, say, 'The API refuses a member\'s create, change and delete: 403, Owner or admin role required',
        'rules, member: create, change and delete are refused by the API (403 Owner or admin role required)', () => ruleWritesRefused(page, state.keepRuleId, true));
      await step(page, say, 'After a reload the owner\'s rule is unchanged and still Active, and the page still offers no control',
        'rules, member: the owner\'s rule is unchanged after the refusals, and the controls stay hidden after a reload', async () => {
          const list = await apiCall(page, 'GET', '/api/workflows');
          assert.equal(list.status, 200);
          assert.equal(list.json.length, 1, `${list.json.length} rules`);
          assert.deepEqual([list.json[0].id, list.json[0].name, list.json[0].is_active], [state.keepRuleId, RULES.keep, true]);
          await openRules(page);
          await row.waitFor();
          await page.getByText(RULE_REASON, { exact: true }).waitFor();
          await row.getByText('Active', { exact: true }).waitFor();
          assert.equal(await page.getByRole('button', { name: 'New task rule' }).count(), 0, 'no New task rule');
          assert.equal(await row.getByRole('button').count(), 0, 'no button on the rule');
          await shot(page, 'rules-member-refused');
        });
      await step(page, say, `${who('greta')} signs in: a guest is sent no task rules at all`,
        'Greta Wren (guest) signs in (task rules)', async () => {
          await signOut(context, page);
          await signIn(page, people.greta.email);
        });
      await step(page, say, 'Her Task rules page lists nothing, offers no control and says who can change the rules',
        'rules, guest: the page lists no rule, offers no write control and says who can change the rules', async () => {
          await openRules(page);
          await page.getByText(NO_RULES).waitFor();
          await page.getByText(RULE_REASON, { exact: true }).waitFor();
          assert.equal(await ruleRow(page, RULES.keep).count(), 0, 'the owner\'s rule is not listed');
          assert.equal(await page.getByRole('button', { name: 'New task rule' }).count(), 0, 'no New task rule');
          assert(!(await pageText(page)).includes(RULES.keep), 'the rule is not named anywhere on the page');
          const list = await apiCall(page, 'GET', '/api/workflows');
          assert.deepEqual([list.status, list.json], [200, []], 'the API sends a guest an empty list');
          await shot(page, 'rules-guest-nothing-listed');
        });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 3. note_to_wiki: the requester sees the title and publishes ----
  await journey('note_to_wiki: requester', async () => {
    const { context, page, say } = await openAs('odette', { video: 'note-to-wiki-requester' });
    try {
      const own = cards(page).filter({ hasText: `A copy of "${fixture.titles.own}"` });
      await step(page, say, 'Before: Knowledge has no page for the owner\'s document',
        'publish, requester: nothing is in Knowledge before the approval (404)', async () => {
          await openKnowledgeList(page);
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.own))).status, 404);
          await shot(page, 'publish-requester-knowledge-before');
        });
      await step(page, say, 'Her Inbox: the card she asked for names the document and says who will read the page',
        'publish, requester: the card names the document and says who will read the page', async () => {
          await openInbox(page);
          await own.waitFor({ timeout: 60_000 });
          await center(own);
          const text = clean(await own.innerText());
          assert(text.includes(CARD_READERS), 'says everyone in the workspace reads it, guests and agents included');
          assert(!text.includes(STAND_IN_RULE), 'the requester\'s card does not carry the stand-in sentence');
          assert(!(await pageText(page)).includes(STORED_TITLE_FIELD), `no "${STORED_TITLE_FIELD}" line on any card`);
          await own.getByRole('button', { name: 'Publish to workspace' }).waitFor();
          await own.getByRole('button', { name: 'Dismiss' }).waitFor();
          await assertActionStatus(page, fixture.cards.own.actionId, 'pending');
          await shot(page, 'publish-requester-card');
        });
      await step(page, say, 'The agent\'s two cards, which she reviews as owner, show no title',
        'publish, stand-in owner: the agent\'s two cards show no title', async () => {
          const untitled = cards(page).filter({ hasText: 'A copy of this document' });
          assert.equal(await untitled.count(), 2, 'two cards without a title');
          await center(untitled.first());
          const text = await pageText(page);
          assert(!text.includes(fixture.titles.hidden) && !text.includes(fixture.titles.openable), 'neither of the agent\'s titles is on the page');
        });
      await step(page, say, 'Publish to workspace on her own card: her approval publishes the document',
        'publish, requester: Publish to workspace publishes the document', async () => {
          await center(own);
          const approved = await clickAndRead(page, own.getByRole('button', { name: 'Publish to workspace' }), 'POST', approvePath(fixture.cards.own.actionId));
          assert.equal(approved.status, 200, JSON.stringify(approved.json));
          assert.equal(approved.json?.success, true, JSON.stringify(approved.json));
          assert.equal(approved.json?.result?.slug, slugOf(fixture.titles.own));
          await settled(page);
          await assertActionStatus(page, fixture.cards.own.actionId, 'approved');
        });
      await step(page, say, 'Her card has left the Inbox; the agent\'s two cards still wait',
        'publish, requester: the approved card leaves the Inbox and the agent\'s two cards stay', async () => {
          await own.waitFor({ state: 'detached' });
          await waitForCount(cards(page), 2, 'two cards left');
          await shot(page, 'publish-requester-approved');
        });
      await step(page, say, 'Knowledge now lists the new page',
        'publish, requester: Knowledge lists the new page', async () => {
          await openKnowledgeList(page);
          await page.getByText(fixture.titles.own, { exact: true }).first().waitFor({ timeout: 60_000 });
          await shot(page, 'publish-requester-knowledge-list');
        });
      await step(page, say, 'The page shows the document as it was',
        'publish, requester: the Knowledge page shows the document', async () => {
          await openKnowledgePage(page, fixture.titles.own, 'The lease runs to March 2027.');
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.own))).status, 200);
          await shot(page, 'publish-requester-knowledge-page');
        });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 4. note_to_wiki: the direct path asks first (no video) ----
  await journey('note_to_wiki: direct path', async () => {
    const queued = Object.entries(fixture.cards).map(([key, card]) => `${key}: ${JSON.stringify(card.direct)}`);
    record('publish, direct path: each of the four direct runs was refused and queued for a full review',
      Object.values(fixture.cards).every((card) => card.direct.success === false && card.direct.requiresApproval === true && card.direct.approvalTier === 'full'),
      queued.join('; '));
    record('publish, direct path: the four direct runs published nothing', fixture.pagesAfterDirectRuns === 0, `${fixture.pagesAfterDirectRuns} Knowledge pages`);
    const { context, page } = await openAs('tobin', { journey: 'direct path' });
    try {
      await check(page, 'publish, direct path: the member\'s card waits for him in his Inbox, still pending, and nothing is published (404)', async () => {
        await openInbox(page);
        await cards(page).first().waitFor({ timeout: 60_000 });
        assert.equal(await cards(page).count(), 1, 'one card');
        await cards(page).first().getByRole('button', { name: 'Publish to workspace' }).waitFor();
        await assertActionStatus(page, fixture.cards.direct.actionId, 'pending');
        assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.direct))).status, 404);
        await shot(page, 'publish-direct-path-card-waits');
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 5. note_to_wiki: a stand-in who cannot open the document ----
  await journey('note_to_wiki: stand-in refused', async () => {
    const { context, page, say } = await openAs('anton', { video: 'note-to-wiki-stand-in-refused' });
    try {
      const hidden = cardOfType(page, 'decision');
      await step(page, say, 'The admin opens the agent\'s private document: no access, and the page does not name it',
        'publish, stand-in: the admin cannot open the hidden document', async () => {
          await openDocument(page, fixture.docs.hidden);
          await page.getByRole('alert').filter({ hasText: NO_ACCESS }).waitFor({ timeout: 90_000 });
          await paintCaption(page);
          assert(!(await pageText(page)).includes(fixture.titles.hidden), 'the page does not name the document');
          await shot(page, 'publish-stand-in-cannot-open');
        });
      await step(page, say, 'His Inbox: two cards from the agent Scout wait for him',
        'publish, stand-in: the agent\'s two cards wait for the admin', async () => {
          await openInbox(page);
          await hidden.waitFor({ timeout: 60_000 });
          await waitForCount(cards(page), 2, 'two cards');
          await assertActionStatus(page, fixture.cards.hidden.actionId, 'pending');
        });
      await step(page, say, 'Neither card names its document, and each states the rule for approving in someone\'s place',
        'publish, stand-in: both cards show no title and state the rule', async () => {
          for (const card of await cards(page).all()) {
            const text = clean(await card.innerText());
            assert(text.includes('A copy of this document'), 'no title on the card');
            assert(text.includes(STAND_IN_RULE), 'the card says the rule');
          }
          const text = await pageText(page);
          assert(!text.includes(fixture.titles.hidden) && !text.includes(fixture.titles.openable), 'neither title is on the page');
          assert(!text.includes(STORED_TITLE_FIELD), `no "${STORED_TITLE_FIELD}" line on any card`);
          await center(hidden);
          await shot(page, 'publish-stand-in-cards');
        });
      await step(page, say, 'He clicks Publish on the card for the private document ("decision"): refused, and the card gives the whole reason',
        'publish, stand-in: Approve is refused for a document they cannot open, and the card shows the whole refusal text and keeps both buttons', async () => {
          await center(hidden);
          const refused = await clickAndRead(page, hidden.getByRole('button', { name: 'Publish to workspace' }), 'POST', approvePath(fixture.cards.hidden.actionId));
          assert.equal(refused.status, 200, JSON.stringify(refused.json));
          assert.deepEqual([refused.json?.status, refused.json?.error], ['pending', REFUSAL]);
          await settled(page);
          await hidden.getByText(/That document cannot be published to Knowledge\./).waitFor();
          await center(hidden);
          const shown = clean(await hidden.innerText());
          assert(shown.includes(REFUSAL), `the card shows every word of the reason; it reads "${shown.slice(-260)}"`);
          await hidden.getByRole('button', { name: 'Publish to workspace' }).waitFor();
          await hidden.getByRole('button', { name: 'Dismiss' }).waitFor();
          assert(!(await pageText(page)).includes(fixture.titles.hidden), 'the refusal does not name the document');
          await shot(page, 'publish-stand-in-refused');
        });
      await step(page, say, 'After a reload the card is still there, pending, with both buttons; nothing was published',
        'publish, stand-in: the refused card stays pending, with both buttons, and nothing is published (404)', async () => {
          await openInbox(page, { reload: true });
          await hidden.waitFor({ timeout: 60_000 });
          await center(hidden);
          await hidden.getByRole('button', { name: 'Publish to workspace' }).waitFor();
          await hidden.getByRole('button', { name: 'Dismiss' }).waitFor();
          await assertActionStatus(page, fixture.cards.hidden.actionId, 'pending');
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.hidden))).status, 404, 'nothing was published');
          await shot(page, 'publish-stand-in-still-pending');
        });
      await step(page, say, 'Dismiss still works: the card is rejected and leaves his Inbox',
        'publish, stand-in: Dismiss still works on the refused card', async () => {
          await center(hidden);
          const rejected = await clickAndRead(page, hidden.getByRole('button', { name: 'Dismiss' }), 'POST', rejectPath(fixture.cards.hidden.actionId));
          assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
          assert.equal(rejected.json?.success, true, JSON.stringify(rejected.json));
          await settled(page);
          await hidden.waitFor({ state: 'detached' });
          await assertActionStatus(page, fixture.cards.hidden.actionId, 'rejected');
          await waitForCount(cards(page), 1, 'one card left');
          await shot(page, 'publish-stand-in-dismissed');
        });
      await step(page, say, 'Knowledge has no page for that document',
        'publish, stand-in: nothing was published for the hidden document (404)', async () => {
          await openKnowledgeList(page);
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.hidden))).status, 404);
          assert(!(await pageText(page)).includes(fixture.titles.hidden), 'the title is not on the Knowledge page');
          await shot(page, 'publish-stand-in-knowledge-without-it');
        });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 6. note_to_wiki: a stand-in who can open the document ----
  await journey('note_to_wiki: stand-in approves', async () => {
    const { context, page, say } = await openAs('anton', { video: 'note-to-wiki-stand-in-approves' });
    try {
      const openable = cardOfType(page, 'resource');
      await step(page, say, `The admin opens the agent's other document, "${fixture.titles.openable}": it is shared with him`,
        'publish, stand-in: the admin can open the shared document', async () => {
          await openDocument(page, fixture.docs.openable);
          await page.getByRole('heading', { level: 1, name: fixture.titles.openable }).waitFor({ timeout: 90_000 });
          // The title shows before the text does: wait for the document's own text.
          await page.getByText('Larkspur Timber').first().waitFor({ timeout: 90_000 });
          await paintCaption(page);
          assert((await pageText(page)).includes('Larkspur Timber'), 'the document shows its text');
          await shot(page, 'publish-stand-in-can-open');
        });
      await step(page, say, 'His Inbox: the card for that document ("resource"), still with no title',
        'publish, stand-in: the card for the document he can open shows no title', async () => {
          await openInbox(page);
          await openable.waitFor({ timeout: 60_000 });
          await center(openable);
          const text = clean(await openable.innerText());
          assert(text.includes('A copy of this document'), 'no title on the card');
          assert(text.includes(STAND_IN_RULE), 'the card says the rule');
          await assertActionStatus(page, fixture.cards.openable.actionId, 'pending');
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.openable))).status, 404, 'not published yet');
          await shot(page, 'publish-stand-in-openable-card');
        });
      await step(page, say, 'Publish to workspace: his approval publishes it, and nothing is left waiting',
        'publish, stand-in: a document they can open is published on their approval', async () => {
          await center(openable);
          const approved = await clickAndRead(page, openable.getByRole('button', { name: 'Publish to workspace' }), 'POST', approvePath(fixture.cards.openable.actionId));
          assert.equal(approved.status, 200, JSON.stringify(approved.json));
          assert.equal(approved.json?.success, true, JSON.stringify(approved.json));
          assert.equal(approved.json?.result?.slug, slugOf(fixture.titles.openable));
          await settled(page);
          await page.getByText(NOTHING_WAITING).waitFor({ timeout: 60_000 });
          await assertActionStatus(page, fixture.cards.openable.actionId, 'approved');
          await shot(page, 'publish-stand-in-approved');
        });
      await step(page, say, 'Knowledge now lists the new page',
        'publish, stand-in: Knowledge lists the new page', async () => {
          await openKnowledgeList(page);
          await page.getByText(fixture.titles.openable, { exact: true }).first().waitFor({ timeout: 60_000 });
          await shot(page, 'publish-stand-in-knowledge-list');
        });
      await step(page, say, 'The page shows the document as it was',
        'publish, stand-in: the Knowledge page shows the document', async () => {
          await openKnowledgePage(page, fixture.titles.openable, 'Larkspur Timber');
          assert.equal((await apiCall(page, 'GET', wikiPath(fixture.titles.openable))).status, 200);
          await shot(page, 'publish-stand-in-knowledge-page');
        });
      await step(page, say, 'An admin may write task rules too: he adds one on the page',
        'rules, admin: creates a rule on the page (201)', async () => {
          await openRules(page);
          await fillRule(page, { name: RULES.admin, status: 'in_review', comment: 'Ready for a look.' });
          const made = await clickAndRead(page, page.getByRole('button', { name: 'Create task rule' }), 'POST', '/api/workflows');
          assert.equal(made.status, 201, JSON.stringify(made.json));
          state.adminRuleId = made.json.id;
          await ruleRow(page, RULES.admin).waitFor();
          await shot(page, 'rules-admin-created');
        });
      await step(page, say, 'He pauses it, then deletes it: the owner\'s rule is the only one left',
        'rules, admin: pauses and deletes a rule on the page (200, 200)', async () => {
          const row = ruleRow(page, RULES.admin);
          const paused = await clickAndRead(page, row.getByRole('button', { name: 'Active', exact: true }), 'PATCH', `/api/workflows/${state.adminRuleId}`);
          assert.equal(paused.status, 200, JSON.stringify(paused.json));
          await row.getByRole('button', { name: 'Paused', exact: true }).waitFor();
          page.once('dialog', (dialog) => { void dialog.accept(); });
          const deleted = await clickAndRead(page, row.getByTitle('Delete'), 'DELETE', `/api/workflows/${state.adminRuleId}`);
          assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
          await row.waitFor({ state: 'detached' });
          await ruleRow(page, RULES.keep).waitFor();
          await shot(page, 'rules-admin-after-delete');
        });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 7 and 8. The dashboard, the Inbox and the Needs you panel: on desktop and on a phone ----
  await journey('mention names: desktop', () => mentionJourney({ label: 'desktop', phone: false, video: 'inbox-mention-desktop' }));
  await journey('mention names: phone', () => mentionJourney({ label: 'phone', phone: true, video: 'inbox-mention-phone' }));

  // ---- 9. Dark mode, once (no video) ----
  await journey('mention names: dark mode', async () => {
    const { context, page } = await openAs('mira', { theme: 'dark', journey: 'dark mode' });
    try {
      await check(page, 'mention, dark mode Inbox: the preview reads as names', async () => {
        await openInbox(page);
        assert.equal(await mentionPreview(page), MENTION_FOR_MEMBER);
        assert(await page.evaluate(() => document.documentElement.classList.contains('dark')), 'the page is in dark mode');
        await page.waitForTimeout(600);
        await shot(page, 'mention-inbox-dark');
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
