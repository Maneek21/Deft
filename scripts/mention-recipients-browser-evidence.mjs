// Browser evidence for #871: who is told when tagged, and the tagger knows.
// In Fernhill Studio, Maya Ortiz (owner) tags Sam Reyes in #budget-room, a
// public channel Sam can read but is not a member of: a quiet note under the
// composer says Sam won't be notified, and after the send Sam is not told or
// recorded as told. In her direct message with Priya the @ list offers no
// @here or @all. In her own document she tags Sam, who can't open it, and the
// note says so. Then Sam joins #budget-room, Maya edits the message, and Sam
// is told. Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-mention-recipients-evidence.ts).
//
// One captioned video (desktop, light) plus shots at laptop (1440) and phone
// (390) widths. Every screenshot is taken only after what it shows has been
// checked; the database is checked too. summary.json lists each check and
// each API result; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_MENTION_REACH_FIXTURE_PATH;
const output = process.env.DEFT_MENTION_REACH_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { maya, priya, sam, budget, dm } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const LAPTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const VIDEO_SIZE = { width: 1080, height: 720 };
const SLOW_MO_MS = 120;
const HOLD_MS = 1500;
const CAPTION_READ_MS = 2200;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const CHAT_NOTE = 'Sam Reyes isn’t in #budget-room and won’t be notified';
const DOC_NOTE = 'Sam Reyes can’t open this document and won’t be notified';
const MENU = 'Mention people, agents, tasks, wikis or documents';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const apiResults = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const record = (call, status, body) => {
  const entry = { call, status, code: body?.code ?? null };
  apiResults.push(entry);
  console.log('API', JSON.stringify(entry));
};

// ---------- Captions and screenshots ----------
const captionText = new WeakMap();
const applyCaption = (page, text) => page.evaluate((value) => {
  sessionStorage.setItem('evidence-caption', value);
  window.__paintEvidenceCaption?.();
}, text).catch(() => undefined);
const caption = async (page, text) => {
  captionText.set(page, text);
  await applyCaption(page, text);
  if (!page.url().startsWith('about:')) await page.waitForTimeout(CAPTION_READ_MS);
};
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: false });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});

async function signIn(page, who) {
  await page.evaluate(() => { try { localStorage.removeItem('deft-access-token'); localStorage.removeItem('deft-refresh-token'); } catch { /* none yet */ } }).catch(() => undefined);
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(who.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

/** An API call with the signed-in person's own session, made from their page. */
const sessionCall = (page, method, apiPath, body) => page.evaluate(async ({ apiBase, method, apiPath, body }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(`${apiBase}${apiPath}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, body: json };
}, { apiBase, method, apiPath, body });

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = false, viewport = LAPTOP } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', colorScheme: 'light',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO_SIZE } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript(() => { try { localStorage.setItem('deft-theme', 'light'); } catch { /* storage not ready */ } });
  await context.addInitScript(() => {
    const loadedAt = Date.now();
    window.__paintEvidenceCaption = () => {
      if (!document.body) return;
      if (!document.documentElement.hasAttribute('data-deft-browser-features') && Date.now() - loadedAt < 5000) return;
      let text = '';
      try { text = sessionStorage.getItem('evidence-caption') ?? ''; } catch { /* storage not ready */ }
      let bar = document.getElementById('evidence-caption');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'evidence-caption';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;padding:10px 16px;'
          + 'background:rgba(15,23,42,.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(bar);
      }
      if (bar.textContent !== text) bar.textContent = text;
      bar.style.display = text && !window.__evidenceCaptionHidden ? 'block' : 'none';
    };
    setInterval(window.__paintEvidenceCaption, 500);
  });
  const page = await context.newPage();
  page.on('domcontentloaded', () => {
    const text = captionText.get(page);
    if (text !== undefined) void applyCaption(page, text);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  const startedAt = Date.now();
  try {
    await run(page);
    if (video) {
      const shortBy = (VIDEO_MIN_SECONDS + 2) * 1000 - (Date.now() - startedAt);
      if (shortBy > 0) await page.waitForTimeout(shortBy);
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
    }
  } catch (error) {
    await page.screenshot({ path: path.join(output, `failure-${name}.png`), fullPage: true }).catch(() => undefined);
    console.log('URL', page.url());
    console.log((await pageText(page).catch(() => '')).slice(-3000));
    throw error;
  } finally {
    const recording = page.video();
    await context.close();
    if (recording) await recording.saveAs(path.join(output, 'videos', `${name}.webm`)).catch(() => undefined);
  }
}

// ---------- Database ----------
async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
async function waitFor(what, read, until, seconds = 60) {
  let value;
  for (let attempt = 0; attempt < seconds; attempt += 1) {
    value = await read();
    if (until(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
}
const mentionState = async (messageId) => (await query(
  `SELECT published_person_ids, publication_revision FROM native_reference_states WHERE source_kind = 'message' AND source_id = $1`, [messageId]))[0];
const deliveriesTo = async (userId) => (await query(
  'SELECT count(*)::int AS n FROM native_mention_deliveries WHERE recipient_user_id = $1', [userId]))[0].n;
const mentionNotices = async (userId) => query(
  `SELECT id, title FROM notifications WHERE user_id = $1 AND type = 'mention' ORDER BY created_at`, [userId]);

// ---------- Pages ----------
const chatHref = (spaceId) => `${base}/chat?space=${encodeURIComponent(spaceId)}`;
const composer = (page) => page.locator('.deft-composer-editor[contenteditable=true]').first();
const documentBody = (page) => page.locator('[aria-label="Document body"][contenteditable=true]').first();
const notes = (page) => page.locator('[data-testid="mention-reach-notes"]');

async function openChat(page, spaceId) {
  await page.goto(chatHref(spaceId), { waitUntil: 'domcontentloaded' });
  await composer(page).waitFor();
  await page.waitForTimeout(1200);
}
async function openDocument(page, documentId) {
  await page.goto(`${base}/d/${encodeURIComponent(documentId)}`, { waitUntil: 'domcontentloaded' });
  await documentBody(page).waitFor();
  await page.waitForTimeout(1500);
}
/** Types `@query` and picks the option that reads `label` in the @ list. */
async function tag(page, editor, query, label) {
  await editor.pressSequentially('@' + query, { delay: 80 });
  const menu = page.getByRole('listbox', { name: MENU });
  await menu.waitFor({ state: 'visible', timeout: 20_000 });
  await menu.getByRole('option').filter({ hasText: label }).first().click();
  await page.waitForTimeout(400);
}
async function expectOneNote(page, text, label) {
  await notes(page).getByText(text, { exact: true }).waitFor({ timeout: 20_000 });
  const shown = (await notes(page).innerText()).split('\n').map((line) => line.trim()).filter(Boolean);
  check(label, shown.length === 1 && shown[0] === text, JSON.stringify(shown));
}

let failed = null;
let documentId = null;
let messageId = null;
try {
  // Maya makes her document through the API and shares it with Priya to view; the dev server compiles each page once.
  await journey('warm-up', {}, async (page) => {
    await signIn(page, maya);
    const made = await sessionCall(page, 'POST', '/api/documents', { title: 'Q3 budget' });
    record('create document as Maya', made.status, made.body);
    documentId = made.body?.document?.id ?? made.body?.id;
    check('Maya makes the document "Q3 budget"', (made.status === 201 || made.status === 200) && typeof documentId === 'string', `HTTP ${made.status}`);
    const shared = await sessionCall(page, 'POST', `/api/documents/${encodeURIComponent(documentId)}/shares`,
      { principal_type: 'user', principal_id: priya.id, role: 'view' });
    record('share the document with Priya to view', shared.status, shared.body);
    check('Priya can view the document; Sam has no access', shared.status === 200 || shared.status === 201, `HTTP ${shared.status}`);
    await openChat(page, budget.id);
    await openChat(page, dm.id);
    await openDocument(page, documentId);
  });

  // Who may ask: Sam (reads #budget-room, not a member) and Priya (can only view the document) are refused.
  await journey('reach-refusals', {}, async (page) => {
    await signIn(page, sam);
    const asked = await sessionCall(page, 'POST', '/api/native-mentions/reach', { context: { kind: 'space', id: budget.id }, person_ids: [priya.id] });
    record('reach in #budget-room as Sam (not a member)', asked.status, asked.body);
    check('A reader who is not a member of #budget-room is not told who is in it (404)', asked.status === 404, `HTTP ${asked.status}`);
    await signIn(page, priya);
    const viewer = await sessionCall(page, 'POST', '/api/native-mentions/reach', { context: { kind: 'document', id: documentId }, person_ids: [sam.id] });
    record('reach in the document as Priya (view only)', viewer.status, viewer.body);
    check('Someone who can only view the document is not told who can open it (404)', viewer.status === 404, `HTTP ${viewer.status}`);
  });

  // The recorded journey: the note in chat, no broadcasts in a DM, the note in a document.
  await journey('tagger-notes', { video: true }, async (page) => {
    await signIn(page, maya);
    await openChat(page, budget.id);
    await caption(page, 'Maya tags Sam in #budget-room. Sam can read the channel but is not a member.');
    const box = composer(page);
    await box.click();
    await box.pressSequentially('Totals for ', { delay: 40 });
    await tag(page, box, 'Sam', 'Sam Reyes');
    await expectOneNote(page, CHAT_NOTE, 'Chat: a quiet note says Sam isn\'t in #budget-room and won\'t be notified');
    await box.pressSequentially('and ', { delay: 40 });
    await tag(page, box, 'Priya', 'Priya Nand');
    await expectOneNote(page, CHAT_NOTE, 'Chat: Priya, a member, gets no note');
    await shot(page, 'chat-note-laptop');
    await box.pressSequentially('please check them', { delay: 30 });
    await box.press('Enter');
    await notes(page).waitFor({ state: 'detached', timeout: 20_000 });
    check('Chat: the note goes once the message is sent', (await notes(page).count()) === 0);

    await caption(page, 'In her direct message with Priya, the @ list offers people only: no @here or @all.');
    await openChat(page, dm.id);
    const dmBox = composer(page);
    await dmBox.click();
    await dmBox.pressSequentially('@', { delay: 80 });
    const menu = page.getByRole('listbox', { name: MENU });
    await menu.getByRole('option').filter({ hasText: 'Priya Nand' }).first().waitFor({ timeout: 20_000 });
    const offered = await menu.innerText();
    check('DM: the @ list offers neither @here nor @all', !offered.includes('@here') && !offered.includes('@all'), offered.replace(/\s+/g, ' ').slice(0, 300));
    await shot(page, 'dm-no-here-or-all');
    await dmBox.press('Escape');

    await caption(page, 'In her document, Maya tags Sam, who can\'t open it.');
    await openDocument(page, documentId);
    const body = documentBody(page);
    await body.click();
    await body.pressSequentially('Review by ', { delay: 40 });
    await tag(page, body, 'Sam', 'Sam Reyes');
    await expectOneNote(page, DOC_NOTE, 'Document: a quiet note says Sam can\'t open it and won\'t be notified');
    await shot(page, 'document-note-laptop');
  });

  // After the send: Priya is told; Sam is neither told nor recorded as told.
  const [sent] = await query(`SELECT id, content FROM messages WHERE space_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`, [budget.id, maya.id]);
  messageId = sent?.id;
  check('The message is in #budget-room and names Sam', Boolean(messageId) && sent.content.includes(sam.id));
  const state = await waitFor('the publication', () => mentionState(messageId), (row) => row && row.publication_revision >= 1);
  check('Priya, a member, is recorded as told', state.published_person_ids.includes(priya.id), JSON.stringify(state.published_person_ids));
  check('Sam, not a member, is not recorded as told', !state.published_person_ids.includes(sam.id), JSON.stringify(state.published_person_ids));
  check('No delivery and no notification for Sam', (await deliveriesTo(sam.id)) === 0 && (await mentionNotices(sam.id)).length === 0);

  // Sam joins #budget-room; Maya edits the message; now Sam is told.
  await journey('sam-joins', {}, async (page) => {
    await signIn(page, sam);
    const joined = await sessionCall(page, 'POST', `/api/spaces/${encodeURIComponent(budget.id)}/join`);
    record('Sam joins #budget-room', joined.status, joined.body);
    check('Sam joins #budget-room', joined.status === 200 || joined.status === 201, `HTTP ${joined.status}`);
  });
  await journey('maya-edits', {}, async (page) => {
    await signIn(page, maya);
    const [current] = await query('SELECT content FROM messages WHERE id = $1', [messageId]);
    const edited = await sessionCall(page, 'PATCH', `/api/messages/${encodeURIComponent(messageId)}`, { content: `${current.content} (updated)` });
    record('Maya edits the message', edited.status, edited.body);
    check('Maya edits the message', edited.status === 200, `HTTP ${edited.status}`);
  });
  const told = await waitFor('Sam\'s mention notification', () => mentionNotices(sam.id), (rows) => rows.length > 0);
  check('After joining, the edit tells Sam (one mention notification)', told.length === 1, JSON.stringify(told.map((row) => row.title)));
  const after = await mentionState(messageId);
  check('Sam is now recorded as told', after.published_person_ids.includes(sam.id), JSON.stringify(after.published_person_ids));
  await journey('sam-inbox', {}, async (page) => {
    await signIn(page, sam);
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/Maya Ortiz mentioned you/).first().waitFor({ timeout: 30_000 });
    check('Sam\'s Inbox shows Maya\'s mention', (await pageText(page)).includes('Maya Ortiz mentioned you'));
    await shot(page, 'sam-told-after-join-laptop');
  });

  // Phone width: the same notes.
  await journey('phone-chat', { viewport: PHONE }, async (page) => {
    // Sam is a member now; for this shot he is taken out of #budget-room again, so the note shows.
    await query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [budget.id, sam.id]);
    await signIn(page, maya);
    await openChat(page, budget.id);
    const box = composer(page);
    await box.click();
    await tag(page, box, 'Sam', 'Sam Reyes');
    await expectOneNote(page, CHAT_NOTE, 'Phone 390: the chat note shows under the composer');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('Phone 390: nothing scrolls sideways in chat', overflow <= 0, `${overflow}px`);
    await shot(page, 'chat-note-phone-390');
  });
  await journey('phone-document', { viewport: PHONE }, async (page) => {
    await signIn(page, maya);
    await openDocument(page, documentId);
    const body = documentBody(page);
    await body.click();
    await page.keyboard.press('End');
    await body.pressSequentially(' ', { delay: 40 });
    await tag(page, body, 'Sam', 'Sam Reyes');
    await expectOneNote(page, DOC_NOTE, 'Phone 390: the document note shows under the editor');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('Phone 390: nothing scrolls sideways in the document', overflow <= 0, `${overflow}px`);
    await shot(page, 'document-note-phone-390');
  });

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 871,
    total: checks.length,
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    screenshots, videos, errors, apiResults, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Mention reach evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
