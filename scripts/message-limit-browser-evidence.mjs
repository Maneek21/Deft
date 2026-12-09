// Browser evidence for the message length limit (#792, release 166), run on
// GitHub Actions only (.github/workflows/message-limit-evidence.yml). Made-up
// people from apps/api/test/fixtures/seed-message-limit-evidence.ts; the
// channel and the thread root are made here through the API.
//
// The limit is 10,000 characters of what the composer sends. The composer sends
// HTML, so one paragraph of text goes out inside <p>…</p> (7 characters more).
// Every send below records how many characters actually went out.
//
// Steps, at 1280 light and at 390 dark (one continuous video each):
//   1. a normal message sends;
//   2. a message just under the limit (9,999 characters sent) sends;
//   3. a message over the limit (10,001 characters sent) is refused with
//      "Message is too long (10,000 characters max).", and the draft and its
//      attachment stay, in the channel and in a thread;
//   4. editing an existing message works as before (laptop, one shot).
// Videos: slowMo, a caption bar per step (hidden in screenshots), a hold on
// each step's final state; each must run 30 s or more, under 10 MB.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_LIMIT_EVIDENCE_FIXTURE;
const output = process.env.DEFT_LIMIT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_LIMIT_EVIDENCE_FIXTURE and DEFT_LIMIT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const HOLD_MS = 3200;
const CAPTION_ID = 'deft-evidence-caption';

const LIMIT = 10_000;
const PARAGRAPH_TAGS = '<p></p>'.length;
const TOO_LONG = 'Message is too long (10,000 characters max).';
const KEPT = 'Your draft and attachments are still here.';
const SENTENCE = 'Harbor Lane holiday orders for the morning crew: rye, sourdough, two dozen buns. ';
/** Made-up text of exactly `length` characters that does not end in a space. */
const textOf = (length) => `${SENTENCE.repeat(Math.ceil(length / SENTENCE.length) + 1).slice(0, length - 1)}.`;
const UNDER = textOf(LIMIT - 1 - PARAGRAPH_TAGS); // 9,992 of text, 9,999 sent
const OVER = textOf(LIMIT + 1 - PARAGRAPH_TAGS); // 9,994 of text, 10,001 sent
const ATTACHMENT = 'rye-order-sheet.txt';
const n = (value) => value.toLocaleString('en-US');

// ---------- checks and screenshots ----------
const summary = {
  pr: 792,
  head: process.env.GITHUB_SHA ?? null,
  rule: 'A new chat message may be up to 10,000 characters of what the composer sends; longer ones are refused, never cut. Edits keep master\'s path and cap.',
  red_then_green: [
    '48552cc87 red: CI 48369560981 failed 16 checks, then f3eec20ce fix',
    '729c4b641 cut the edit limit (edits keep the path on master): CI 48373838520 green',
  ],
  steps: [],
  sends: [],
};
let failed = 0;
const record = (step, name, pass, detail) => {
  summary.steps.push({ step, name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} [${step}] ${name}${detail ? ` — ${detail}` : ''}`);
};
async function check(page, step, name, fn) {
  try {
    const detail = await fn();
    record(step, name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(step, name, false, String(error?.message ?? error).split('\n')[0].slice(0, 700));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`), fullPage: true }).catch(() => {});
  }
}
async function shot(page, name) {
  await page.evaluate((id) => { const bar = document.getElementById(id); if (bar) bar.style.visibility = 'hidden'; }, CAPTION_ID).catch(() => {});
  try {
    await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: false, caret: 'initial' });
  } finally {
    await page.evaluate((id) => { const bar = document.getElementById(id); if (bar) bar.style.visibility = ''; }, CAPTION_ID).catch(() => {});
  }
}
const caption = (page, text) => page.evaluate(([id, value]) => {
  try { sessionStorage.setItem(id, value); } catch {}
  window.__deftEvidenceCaption?.();
}, [CAPTION_ID, text]);
const hold = (page, ms = HOLD_MS) => page.waitForTimeout(ms);
function videoSeconds(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return out.split('\n').map(Number).filter(Number.isFinite).reduce((max, t) => Math.max(max, t), 0);
}

const errors = [];
const watch = (page, who) => {
  page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${who}: ${response.status()} ${response.url().split('?')[0]}`); });
};

// ---------- the API, for setup ----------
async function apiLogin(email) {
  const res = await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: fixture.password }),
  });
  const body = await res.json().catch(() => null);
  assert(res.ok && body?.accessToken, `API sign-in for ${email.split('@')[0]} answered ${res.status}`);
  return body.accessToken;
}
async function apiCall(token, method, route, json) {
  const res = await fetch(`${apiBase}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify(json),
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body };
}

// ---------- browsers ----------
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext({ theme = 'light', phone = false, video = null } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}),
    ...(video ? { recordVideo: { dir: videoDir, size: viewport } } : {}),
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch {} }, theme);
  if (video) {
    await context.addInitScript((id) => {
      const draw = () => {
        let text = null;
        try { text = sessionStorage.getItem(id); } catch {}
        if (!text || !document.documentElement) return;
        let bar = document.getElementById(id);
        if (!bar) {
          bar = document.createElement('div');
          bar.id = id;
          bar.setAttribute('aria-hidden', 'true');
          Object.assign(bar.style, {
            position: 'fixed', left: '0', right: '0', top: '0', zIndex: '2147483647', padding: '10px 16px',
            background: 'rgba(17, 17, 27, 0.9)', color: '#ffffff', font: '600 18px/1.35 system-ui, sans-serif',
            textAlign: 'center', pointerEvents: 'none',
          });
          document.documentElement.appendChild(bar);
        }
        if (bar.textContent !== text) bar.textContent = text;
      };
      window.__deftEvidenceCaption = draw;
      const start = () => { draw(); setInterval(draw, 250); };
      if (document.readyState === 'complete') start(); else window.addEventListener('load', start, { once: true });
    }, CAPTION_ID);
  }
  contexts.push({ context, video });
  return context;
}
async function finish(context, page) {
  const entry = contexts.find((c) => c.context === context);
  const video = page?.video();
  await context.close();
  if (entry?.video && video) {
    const target = path.join(output, `${entry.video}.webm`);
    await video.saveAs(target);
    await video.delete().catch(() => {});
    let size = (await stat(target)).size;
    let note = '';
    if (size >= MAX_VIDEO_BYTES) {
      // Playwright records at a near-constant rate, so a held laptop frame still costs; VP9 keeps the same frames smaller.
      const recorded = size;
      const smaller = target.replace(/\.webm$/, '.vp9.webm');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', target, '-an', '-c:v', 'libvpx-vp9', '-crf', '36', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', smaller]);
      await rename(smaller, target);
      size = (await stat(target)).size;
      note = `; re-encoded as VP9 from ${(recorded / 1024 / 1024).toFixed(2)} MB`;
    }
    record('video', `${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB${note}`);
    let seconds = 0;
    let detail;
    try { seconds = videoSeconds(target); detail = `${seconds.toFixed(1)} s`; } catch (error) { detail = `ffprobe failed: ${String(error?.message ?? error).split('\n')[0]}`; }
    record('video', `${entry.video}.webm runs ${MIN_VIDEO_SECONDS} s or more`, seconds >= MIN_VIDEO_SECONDS, detail);
  }
}
async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

// The edit box is a .deft-editor too; composers are the others. The channel's comes first, an open thread's last.
const COMPOSER = '.deft-editor:not([aria-label="Edit message"])';
const channelBox = (page) => page.locator(COMPOSER).first();
const threadBox = (page) => page.locator(COMPOSER).last();
const fileInput = (page, where) => (where === 'thread' ? page.locator('input[type=file]').last() : page.locator('input[type=file]').first());
const shown = async (box) => (await box.innerText()).replace(/\n+$/, '');
async function openChannel(page, spaceId) {
  await page.goto(`${base}/chat?space=${spaceId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((url) => url.searchParams.get('space') === spaceId, { timeout: 30_000 });
  await channelBox(page).waitFor({ timeout: 30_000 });
}
/** Pastes `text` into an emptied box, the way a person pastes from the clipboard. */
async function paste(page, box, text) {
  await box.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.evaluate((value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  if ((await shown(box)).length !== text.length) {
    // A browser that drops synthetic clipboard data: insert the same text as one input.
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(text);
  }
  assert.equal((await shown(box)).length, text.length, 'the whole text is in the box');
}
/** Presses Enter in a box and returns what the server answered and how many characters went out. */
async function send(page, label, method = 'POST') {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === method && /^\/api\/messages\/[^/]+$/.test(new URL(r.url()).pathname), { timeout: 30_000 }),
    page.keyboard.press('Enter'),
  ]);
  const sent = JSON.parse(response.request().postData() ?? '{}');
  const body = await response.json().catch(() => null);
  const result = { label, method, status: response.status(), sent_characters: String(sent.content ?? '').length, code: body?.code ?? null };
  summary.sends.push(result);
  return { ...result, body };
}
async function expectAccepted(page, box, text, where) {
  const answer = await send(page, `${where}: ${n(text.length)} characters of text`);
  assert.equal(answer.status, 201, `${where}: the server answered ${answer.status}`);
  const id = answer.body?.id ?? answer.body?.message?.id;
  assert.ok(id, 'the new message has an id');
  const row = page.locator(`[data-message-id="${id}"]`).first();
  await row.waitFor({ timeout: 15_000 });
  await row.scrollIntoViewIfNeeded();
  assert.ok((await row.innerText()).includes(text.slice(0, 40)), `${where}: the message shows its text`);
  const end = Date.now() + 8_000;
  while (Date.now() < end && (await shown(box)) !== '') await page.waitForTimeout(150);
  assert.equal(await shown(box), '', `${where}: the composer is empty after the send`);
  return { id, row, sent: answer.sent_characters };
}
/** Attaches the file to one composer. On a laptop the channel's refused draft keeps its own file
 *  while the thread is open, so the chips are counted, and the thread's is the last one. */
async function attach(page, where) {
  const chips = page.getByRole('button', { name: `Remove ${ATTACHMENT}`, exact: true });
  const before = await chips.count();
  await fileInput(page, where).setInputFiles({ name: ATTACHMENT, mimeType: 'text/plain', buffer: Buffer.from('Rye: 40 loaves\nSourdough: 25 loaves\n') });
  const end = Date.now() + 30_000;
  while (Date.now() < end && (await chips.count()) !== before + 1) await page.waitForTimeout(150);
  assert.equal(await chips.count(), before + 1, `${where}: the file is attached`);
  return { chips, expected: before + 1, chip: where === 'thread' ? chips.last() : chips.first() };
}
async function expectRefusedKeepingDraft(page, box, where) {
  await paste(page, box, OVER);
  const { chips, expected, chip } = await attach(page, where);
  await box.click();
  await page.keyboard.press('ControlOrMeta+End');
  const answer = await send(page, `${where}: ${n(OVER.length)} characters of text and ${ATTACHMENT}`);
  assert.equal(answer.status, 400, `${where}: the server answered ${answer.status}`);
  assert.equal(answer.code, 'MESSAGE_TOO_LONG');
  assert.equal(answer.sent_characters, LIMIT + 1, `${where}: 10,001 characters sent`);
  const alert = page.getByRole('alert').filter({ hasText: TOO_LONG }).last();
  await alert.waitFor({ timeout: 15_000 });
  assert.equal((await alert.innerText()).trim(), `${TOO_LONG} ${KEPT}`);
  assert.equal(await shown(box), OVER, `${where}: the draft is still in the box`);
  assert.equal(await chips.count(), expected, `${where}: the attachment is still there`);
  assert.ok(await chip.isVisible(), `${where}: the attachment is on screen`);
  const fits = await alert.evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; });
  assert.ok(fits, `${where}: the message fits the screen`);
  return `${n(answer.sent_characters)} characters sent; 400 MESSAGE_TOO_LONG; "${TOO_LONG}" shown; draft of ${n(OVER.length)} and ${ATTACHMENT} kept`;
}
async function openThreadByReply(page, words) {
  const row = page.locator('[data-message-id]').filter({ hasText: words }).first();
  await row.hover();
  await row.locator('button[title="Reply"]').click();
  await page.getByRole('heading', { name: 'Thread', exact: true }).waitFor({ timeout: 15_000 });
  await threadBox(page).waitFor({ timeout: 15_000 });
}

/** Steps 1 and 2 in the channel; returns the normal message so step 4 can edit it. */
async function sendNormalAndUnder(page, label) {
  let normal = null;
  await check(page, '2', `${label}: a message just under the limit (${n(UNDER.length)} of text, 9,999 sent) sends`, async () => {
    await caption(page, `${label}: a long message, 9,999 characters sent. It goes through`);
    await paste(page, channelBox(page), UNDER);
    const accepted = await expectAccepted(page, channelBox(page), UNDER, `${label} channel, just under`);
    assert.equal(accepted.sent, LIMIT - 1, '9,999 characters sent');
    await hold(page);
    await shot(page, `${label === 'laptop' ? '01-laptop' : '05-phone-dark'}-just-under-10000-sent`);
    return `${n(accepted.sent)} characters sent; 201`;
  });
  await check(page, '1', `${label}: a normal message sends`, async () => {
    await caption(page, `${label}: a normal message. It goes through`);
    const words = label === 'laptop' ? 'Rye is proofing, out by 6.' : 'Buns are boxed for pickup.';
    await channelBox(page).click();
    await page.keyboard.type(words, { delay: 30 });
    const accepted = await expectAccepted(page, channelBox(page), words, `${label} channel, normal`);
    normal = { ...accepted, words };
    await hold(page);
    await shot(page, `${label === 'laptop' ? '02-laptop' : '06-phone-dark'}-normal-message-sent`);
    return `${n(accepted.sent)} characters sent; 201`;
  });
  return normal;
}

let exitCode = 0;
try {
  // ---- 0. Setup: Noor makes #holiday-orders, adds Ellis, posts the thread root ----
  const noorToken = await apiLogin(fixture.people.noor.email);
  const made = await apiCall(noorToken, 'POST', '/api/spaces', { name: 'holiday-orders', type: 'public' });
  assert.ok([200, 201].includes(made.status), `create #holiday-orders: ${made.status}`);
  const spaceId = made.body?.id ?? made.body?.space?.id;
  assert.ok(spaceId, '#holiday-orders has an id');
  const added = await apiCall(noorToken, 'POST', `/api/spaces/${spaceId}/members`, { user_id: fixture.people.ellis.id });
  assert.ok([200, 201].includes(added.status), `add Ellis: ${added.status}`);
  const root = await apiCall(noorToken, 'POST', `/api/messages/${spaceId}`, { content: 'Holiday order schedule' });
  assert.ok([200, 201].includes(root.status), `post the thread root: ${root.status}`);
  const rootId = root.body?.id ?? root.body?.message?.id;
  assert.ok(rootId, 'the thread root has an id');
  record('setup', '#holiday-orders with Ellis in it, and a message from Noor to reply to', true);

  // ---- Laptop, 1280, light ----
  const laptop = await newContext({ video: 'laptop-1280-light' });
  const page = await laptop.newPage();
  watch(page, 'ellis-laptop');
  await caption(page, 'Laptop, light: Ellis signs in and opens #holiday-orders');
  await signIn(page, fixture.people.ellis.email);
  await openChannel(page, spaceId);
  await hold(page);
  const normal = await sendNormalAndUnder(page, 'laptop');
  await check(page, '4', 'laptop: editing an existing message works as before', async () => {
    assert.ok(normal, 'the normal message was sent');
    await caption(page, 'Ellis edits the normal message (Arrow Up) and saves it');
    await channelBox(page).click();
    await page.keyboard.press('ArrowUp');
    const edit = page.locator('[aria-label="Edit message"]');
    await edit.waitFor({ timeout: 15_000 });
    await edit.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' Sourdough at 7.', { delay: 40 });
    const answer = await send(page, 'laptop: edit of the normal message', 'PATCH');
    assert.equal(answer.status, 200, `the edit was answered ${answer.status}`);
    await edit.waitFor({ state: 'detached', timeout: 15_000 });
    const row = page.locator(`[data-message-id="${normal.id}"]`).first();
    const end = Date.now() + 10_000;
    while (Date.now() < end && !(await row.innerText()).includes('Sourdough at 7.')) await page.waitForTimeout(200);
    assert.ok((await row.innerText()).includes(`${normal.words} Sourdough at 7.`), 'the message shows the edited text');
    await hold(page);
    await shot(page, '03-laptop-edit-saved');
    return `PATCH 200; the message now reads "${normal.words} Sourdough at 7."`;
  });
  await check(page, '3', 'laptop: over the limit in the channel is refused with the words; the draft and attachment stay', async () => {
    await caption(page, 'Ellis pastes 9,994 characters (10,001 sent), attaches a file and presses Enter');
    const detail = await expectRefusedKeepingDraft(page, channelBox(page), 'channel');
    await caption(page, 'Refused: "Message is too long (10,000 characters max)." The draft and the file stay');
    await hold(page);
    await shot(page, '04a-laptop-channel-over-refused-draft-and-file-kept');
    return detail;
  });
  await check(page, '3', 'laptop: over the limit in a thread is refused with the words; the draft and attachment stay', async () => {
    await caption(page, 'Ellis replies in the thread on "Holiday order schedule", over the limit, with a file');
    await openThreadByReply(page, 'Holiday order schedule');
    const detail = await expectRefusedKeepingDraft(page, threadBox(page), 'thread');
    await caption(page, 'Refused in the thread too; the reply and the file stay');
    await hold(page, 4000);
    await shot(page, '04b-laptop-thread-over-refused-draft-and-file-kept');
    return detail;
  });
  await finish(laptop, page);

  // ---- Phone, 390, dark ----
  const phoneContext = await newContext({ phone: true, theme: 'dark', video: 'phone-390-dark' });
  const phone = await phoneContext.newPage();
  watch(phone, 'ellis-phone');
  await caption(phone, 'Phone, dark: Ellis signs in and opens #holiday-orders');
  await signIn(phone, fixture.people.ellis.email);
  await openChannel(phone, spaceId);
  await hold(phone);
  await sendNormalAndUnder(phone, 'phone');
  await check(phone, '3', 'phone, dark: over the limit in the channel is refused with the words; the draft and attachment stay', async () => {
    await caption(phone, 'Ellis pastes 10,001 characters sent, attaches a file and sends');
    const detail = await expectRefusedKeepingDraft(phone, channelBox(phone), 'channel');
    await caption(phone, 'Refused; the draft and the file stay');
    await hold(phone);
    await shot(phone, '07a-phone-dark-channel-over-refused-draft-and-file-kept');
    return detail;
  });
  await check(phone, '3', 'phone, dark: over the limit in a thread is refused with the words; the draft and attachment stay', async () => {
    await caption(phone, 'Ellis opens the thread on "Holiday order schedule" and replies over the limit with a file');
    await phone.goto(`${base}/chat?space=${spaceId}&thread=${rootId}`, { waitUntil: 'domcontentloaded' });
    await phone.getByRole('heading', { name: 'Thread', exact: true }).waitFor({ timeout: 30_000 });
    await threadBox(phone).waitFor({ timeout: 15_000 });
    const detail = await expectRefusedKeepingDraft(phone, threadBox(phone), 'thread');
    const noSideScroll = await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.ok(noSideScroll, 'no sideways scroll');
    await caption(phone, 'Refused in the thread; the reply and the file stay');
    await hold(phone, 4000);
    await shot(phone, '07b-phone-dark-thread-over-refused-draft-and-file-kept');
    return detail;
  });
  await finish(phoneContext, phone);

  record('all', 'no page errors and no 5xx answers', errors.length === 0, errors.slice(0, 5).join(' | ') || undefined);
} catch (error) {
  console.error(error);
  record('setup', `the journey stopped: ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`, false);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  summary.passed = summary.steps.filter((s) => s.pass).length;
  summary.total = summary.steps.length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  if (failed) exitCode = 1;
  console.log(`${summary.passed}/${summary.total} checks passed`);
  process.exit(exitCode);
}
