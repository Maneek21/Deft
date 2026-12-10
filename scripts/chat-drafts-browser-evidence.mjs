// Browser evidence for kept chat drafts (#783), run on GitHub Actions only
// (.github/workflows/chat-drafts-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-chat-drafts-evidence.ts; channels and messages
// are made here through the API.
//
// Desktop (light, one continuous video): a draft survives a channel switch and
// a reload; a thread draft comes back only in its own thread; it is gone after
// a send; sign-out leaves nothing in the tab and the next person sees nothing.
// Phone (dark, one continuous video): the same draft and thread behaviour.
// Every request and socket frame the pages send is checked: no draft text that
// was never sent appears in any of them, and the sent message goes out once.
// Videos: slowMo, a caption bar per step (hidden in screenshots), a hold on
// each step's final state; each must run 30 s or more, under 10 MB.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_DRAFTS_EVIDENCE_FIXTURE;
const output = process.env.DEFT_DRAFTS_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_DRAFTS_EVIDENCE_FIXTURE and DEFT_DRAFTS_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const HOLD_MS = 1800;
const CAPTION_ID = 'deft-evidence-caption';
const DRAFT_PREFIX = 'deft-chat-draft:';

// ---------- what Riley types (made up) ----------
const CHANNEL_DRAFT = 'Venue deposit is due Friday';       // sent at step 5
const THREAD_DRAFT = 'I can drive the second van';          // never sent
const SECRET_DRAFT = 'Codename Quarry stays internal';      // never sent
const PHONE_DRAFT = 'Phone draft for the venue team';       // never sent
const PHONE_THREAD_DRAFT = 'Phone reply about the shuttle'; // never sent
const NEVER_SENT = [THREAD_DRAFT, SECRET_DRAFT, PHONE_DRAFT, PHONE_THREAD_DRAFT];

// ---------- checks and screenshots ----------
const summary = { checks: [] };
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, String(error?.message ?? error).split('\n')[0].slice(0, 700));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`), fullPage: true }).catch(() => {});
    throw error;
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

// ---------- every request and socket frame, for the "nothing sent" proof ----------
const errors = [];
/** { who, kind, method, path, body } — bodies stay in memory only, never in the artifact. */
const traffic = [];
const watch = (page, who) => {
  page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${who}: ${response.status()} ${response.url().split('?')[0]}`); });
  page.on('request', (request) => {
    const address = new URL(request.url());
    traffic.push({ who, kind: 'http', method: request.method(), path: address.pathname, body: `${request.url()} ${request.postData() ?? ''}` });
  });
  page.on('websocket', (socket) => {
    socket.on('framesent', (frame) => traffic.push({ who, kind: 'socket', method: 'SEND', path: new URL(socket.url()).pathname, body: String(frame.payload ?? '') }));
  });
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
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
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
    const size = (await stat(target)).size;
    record(`video ${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
    let seconds = 0;
    let detail;
    try { seconds = videoSeconds(target); detail = `${seconds.toFixed(1)} s`; } catch (error) { detail = `ffprobe failed: ${String(error?.message ?? error).split('\n')[0]}`; }
    record(`video ${entry.video}.webm runs ${MIN_VIDEO_SECONDS} s or more`, seconds >= MIN_VIDEO_SECONDS, detail);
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
/** The channel composer is the first editor; an open thread's composer is the second. */
const channelBox = (page) => page.locator('.deft-editor').first();
const threadBox = (page) => page.locator('.deft-editor').nth(1);
async function boxText(box) { return (await box.innerText()).trim(); }
/** Waits until the composer settles on `want` (a kept draft is restored just after the editor mounts). */
async function expectBox(box, want, label) {
  await box.waitFor({ timeout: 30_000 });
  const end = Date.now() + 8_000;
  let seen = '';
  while (Date.now() < end) {
    seen = await boxText(box);
    if (seen === want) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label}: the composer shows "${seen}", expected "${want}"`);
}
async function openChannel(page, spaceId, viaSidebar) {
  if (viaSidebar) await page.locator(`a[href="/chat?space=${spaceId}"]`).first().click();
  else await page.goto(`${base}/chat?space=${spaceId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((url) => url.searchParams.get('space') === spaceId, { timeout: 30_000 });
  await channelBox(page).waitFor({ timeout: 30_000 });
}
async function typeIn(page, box, words) {
  await box.click();
  await page.keyboard.type(words, { delay: 40 });
}
const keptKeys = (page) => page.evaluate((prefix) => Object.keys(sessionStorage).filter((k) => k.startsWith(prefix)), DRAFT_PREFIX);
const messageRow = (page, words) => page.locator('[data-message-id]').filter({ hasText: words }).first();
async function openThread(page, words) {
  const row = messageRow(page, words);
  await row.hover();
  await row.locator('button[title="Reply"]').click();
  await page.getByRole('heading', { name: 'Thread', exact: true }).waitFor();
  await threadBox(page).waitFor({ timeout: 15_000 });
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

let exitCode = 0;
try {
  // ---- 0. Setup: two channels Jordan makes and adds Riley to, two messages to reply to ----
  const jordanToken = await apiLogin(fixture.people.jordan.email);
  const ids = {};
  for (const name of ['launch-crew', 'venue-team']) {
    const made = await apiCall(jordanToken, 'POST', '/api/spaces', { name, type: 'public' });
    assert.ok([200, 201].includes(made.status), `create #${name}: ${made.status}`);
    ids[name] = made.body?.id ?? made.body?.space?.id;
    assert.ok(ids[name], `#${name} has an id`);
    const added = await apiCall(jordanToken, 'POST', `/api/spaces/${ids[name]}/members`, { user_id: fixture.people.riley.id });
    assert.ok([200, 201].includes(added.status), `add Riley to #${name}: ${added.status}`);
  }
  for (const content of ['Shuttle plan for Saturday', 'Badge printing order']) {
    const posted = await apiCall(jordanToken, 'POST', `/api/messages/${ids['launch-crew']}`, { content });
    assert.ok([200, 201].includes(posted.status), `post "${content}": ${posted.status}`);
    ids[content] = posted.body?.id ?? posted.body?.message?.id;
  }
  record('setup: #launch-crew and #venue-team with Riley in both, two messages from Jordan to reply to', true);

  // ---- 1. Desktop (light) ----
  const desktop = await newContext({ video: 'desktop-drafts' });
  const page = await desktop.newPage();
  watch(page, 'riley-desktop');
  await check(page, 'a half-written message survives switching to another channel and back, straight after typing', async () => {
    await caption(page, 'Riley signs in and opens #launch-crew');
    await signIn(page, fixture.people.riley.email);
    await openChannel(page, ids['launch-crew'], false);
    await caption(page, 'Riley starts a message, then switches to #venue-team at once');
    await typeIn(page, channelBox(page), CHANNEL_DRAFT);
    await openChannel(page, ids['venue-team'], true);
    await expectBox(channelBox(page), '', '#venue-team');
    await hold(page);
    await caption(page, 'Back in #launch-crew: the half-written message is still there');
    await openChannel(page, ids['launch-crew'], true);
    await expectBox(channelBox(page), CHANNEL_DRAFT, '#launch-crew after the switch');
    await hold(page);
    await shot(page, '01-draft-back-after-switch');
  });
  await check(page, 'the draft survives a reload', async () => {
    await caption(page, 'Reload the page: the draft is still there');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectBox(channelBox(page), CHANNEL_DRAFT, 'after a reload');
    await hold(page);
    await shot(page, '02-draft-back-after-reload');
  });
  await check(page, 'a thread draft comes back only in its own thread, and the channel keeps its own draft', async () => {
    await caption(page, 'Reply in the thread on "Shuttle plan for Saturday"');
    await openThread(page, 'Shuttle plan for Saturday');
    await typeIn(page, threadBox(page), THREAD_DRAFT);
    await caption(page, 'Open another thread: it starts empty');
    await openThread(page, 'Badge printing order');
    await expectBox(threadBox(page), '', 'the other thread');
    await expectBox(channelBox(page), CHANNEL_DRAFT, 'the channel composer');
    await hold(page);
    await caption(page, 'Back to the first thread: its reply is still there');
    await openThread(page, 'Shuttle plan for Saturday');
    await expectBox(threadBox(page), THREAD_DRAFT, 'the first thread');
    await expectBox(channelBox(page), CHANNEL_DRAFT, 'the channel composer');
    await hold(page);
    await shot(page, '03-thread-draft-only-in-its-thread');
  });
  await check(page, 'after a send the draft is gone: not after a switch, not after a reload', async () => {
    await caption(page, 'Riley keeps another draft in #venue-team');
    await openChannel(page, ids['venue-team'], true);
    await typeIn(page, channelBox(page), SECRET_DRAFT);
    await openChannel(page, ids['launch-crew'], true);
    await expectBox(channelBox(page), CHANNEL_DRAFT, '#launch-crew');
    await caption(page, 'Send the message in #launch-crew');
    await channelBox(page).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await messageRow(page, CHANNEL_DRAFT).waitFor({ timeout: 15_000 });
    await expectBox(channelBox(page), '', 'straight after the send');
    await hold(page);
    await caption(page, 'Switch away and back, then reload: nothing comes back');
    await openChannel(page, ids['venue-team'], true);
    await expectBox(channelBox(page), SECRET_DRAFT, '#venue-team keeps its draft');
    await openChannel(page, ids['launch-crew'], true);
    await expectBox(channelBox(page), '', 'after a switch');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectBox(channelBox(page), '', 'after a reload');
    const keys = await keptKeys(page);
    assert.ok(!keys.some((k) => k.endsWith(`:${ids['launch-crew']}`)), `a #launch-crew draft is still kept: ${keys.length} keys`);
    await hold(page);
    await shot(page, '04-gone-after-send');
  });
  await check(page, 'sign-out leaves no kept draft in the tab, and the next person in the same tab sees nothing', async () => {
    await caption(page, 'Riley signs out with a draft still in #venue-team');
    await openChannel(page, ids['venue-team'], true);
    await expectBox(channelBox(page), SECRET_DRAFT, '#venue-team before sign-out');
    await page.locator('button[title="More options"]').first().click();
    const item = page.getByRole('menuitem', { name: 'Log out' });
    await (await item.count() ? item : page.getByText('Log out', { exact: true })).first().click();
    await page.waitForURL((url) => url.pathname.includes('login'), { timeout: 30_000 });
    assert.deepEqual(await keptKeys(page), [], 'no draft is kept after sign-out');
    await hold(page);
    await shot(page, '05-signed-out-nothing-kept');
    await caption(page, 'Jordan signs in on the same computer and opens #venue-team');
    await signIn(page, fixture.people.jordan.email);
    await openChannel(page, ids['venue-team'], false);
    await expectBox(channelBox(page), '', "Jordan's #venue-team composer");
    assert.ok(!(await keptKeys(page)).some((k) => k.includes(fixture.people.riley.id)), "none of Riley's drafts are in the tab");
    await hold(page);
    await shot(page, '06-next-person-sees-nothing');
  });
  await finish(desktop, page);

  // ---- 2. Phone, dark ----
  const phoneContext = await newContext({ phone: true, theme: 'dark', video: 'phone-dark-drafts' });
  const phone = await phoneContext.newPage();
  watch(phone, 'riley-phone');
  await check(phone, 'phone, dark: a draft comes back after leaving the channel and returning', async () => {
    await caption(phone, 'Phone, dark: Riley opens #venue-team');
    await signIn(phone, fixture.people.riley.email);
    await openChannel(phone, ids['venue-team'], false);
    await typeIn(phone, channelBox(phone), PHONE_DRAFT);
    await hold(phone);
    await caption(phone, 'Open #launch-crew: it starts empty');
    await openChannel(phone, ids['launch-crew'], false);
    await expectBox(channelBox(phone), '', '#launch-crew on the phone');
    await hold(phone);
    await caption(phone, 'Back in #venue-team: the draft is still there');
    await openChannel(phone, ids['venue-team'], false);
    await expectBox(channelBox(phone), PHONE_DRAFT, '#venue-team on the phone');
    assert.ok(await noSideScroll(phone), 'no sideways scroll');
    await hold(phone);
    await shot(phone, '07-phone-dark-draft-back');
  });
  await check(phone, 'phone, dark: a thread reply comes back only in its own thread', async () => {
    const thread = (id) => phone.goto(`${base}/chat?space=${ids['launch-crew']}&thread=${id}`, { waitUntil: 'domcontentloaded' });
    const box = () => phone.locator('.deft-editor').last();
    await caption(phone, 'Reply in the shuttle thread');
    await thread(ids['Shuttle plan for Saturday']);
    await phone.getByRole('heading', { name: 'Thread', exact: true }).waitFor({ timeout: 30_000 });
    await typeIn(phone, box(), PHONE_THREAD_DRAFT);
    await hold(phone);
    await caption(phone, 'The badge thread starts empty');
    await thread(ids['Badge printing order']);
    await phone.getByRole('heading', { name: 'Thread', exact: true }).waitFor({ timeout: 30_000 });
    await expectBox(box(), '', 'the badge thread');
    await hold(phone);
    await caption(phone, 'Back in the shuttle thread: the reply is still there');
    await thread(ids['Shuttle plan for Saturday']);
    await phone.getByRole('heading', { name: 'Thread', exact: true }).waitFor({ timeout: 30_000 });
    await expectBox(box(), PHONE_THREAD_DRAFT, 'the shuttle thread');
    assert.ok(await noSideScroll(phone), 'no sideways scroll');
    await hold(phone, 2500);
    await shot(phone, '08-phone-dark-thread-draft');
  });
  await finish(phoneContext, phone);

  // ---- 3. Nothing sent: every request and socket frame ----
  const carrying = traffic.filter((t) => NEVER_SENT.some((words) => t.body.includes(words)));
  record('no request or socket frame carries any draft text that was never sent', carrying.length === 0,
    `${traffic.length} requests and frames checked${carrying.length ? `; carrying: ${carrying.map((t) => `${t.kind} ${t.method} ${t.path}`).join(', ')}` : ''}`);
  const sentCarriers = traffic.filter((t) => t.body.includes(CHANNEL_DRAFT));
  const sentPosts = sentCarriers.filter((t) => t.kind === 'http' && t.method === 'POST' && t.path === `/api/messages/${ids['launch-crew']}`);
  record('the draft that was sent went out only in its one send', sentPosts.length === 1 && sentCarriers.length === 1,
    sentCarriers.map((t) => `${t.kind} ${t.method} ${t.path.replace(/[0-9a-f-]{36}/g, ':id')}`).join(', ') || 'none');
  await writeFile(path.join(output, 'requests.json'), JSON.stringify({
    note: 'Every request and socket frame the evidence pages sent (bodies not kept here). carries_draft: true would mean draft text that was never sent left the browser.',
    never_sent_drafts: NEVER_SENT,
    traffic: traffic.map((t) => ({ who: t.who, kind: t.kind, method: t.method, path: t.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id'), carries_draft: NEVER_SENT.some((words) => t.body.includes(words)) })),
  }, null, 2));
  record('no page errors and no 5xx answers', errors.length === 0, errors.slice(0, 5).join(' | ') || undefined);
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  if (failed) exitCode = 1;
  console.log(`${summary.checks.filter((c) => c.pass).length}/${summary.checks.length} checks passed`);
  process.exit(exitCode);
}
