// Browser evidence for the phone chat header (#834), run on GitHub Actions only
// (.github/workflows/chat-header-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-chat-header-evidence.ts; the channel and its
// messages are made here through the API.
//
// Phone, 390 px, light and dark: the Chat view has no Chat/Docs tab row; More
// lists Chat (checked) and Docs, a separator, then Members and Mute; picking
// Docs shows the Docs view with a "Docs" chip after the channel name; the chip
// goes back to Chat. Light runs as one continuous video (40 s or less).
// Phone, 360 px, dark: the Docs view with its chip clips nothing.
// Desktop, 1440 px, light: the inline Chat/Docs tabs, unchanged, and no chip.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_HEADER_EVIDENCE_FIXTURE;
const output = process.env.DEFT_HEADER_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_HEADER_EVIDENCE_FIXTURE and DEFT_HEADER_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 40;
const HOLD_MS = 1500;
const CAPTION_ID = 'deft-evidence-caption';
const CHANNEL = 'launch-crew';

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
const browser = await chromium.launch({ headless: true, slowMo: 250 });
const contexts = [];
let signedIn = null; // storage state after Riley's sign-in, so the video starts on the channel
async function newContext({ theme = 'light', width = 390, phone = true, video = null } = {}) {
  const viewport = phone ? { width, height: 844 } : { width: 1440, height: 960 };
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}),
    ...(signedIn ? { storageState: signedIn } : {}),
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
            position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483647', padding: '10px 16px',
            background: 'rgba(17, 17, 27, 0.9)', color: '#ffffff', font: '600 17px/1.35 system-ui, sans-serif',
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
    let seconds = Infinity;
    let detail;
    try { seconds = videoSeconds(target); detail = `${seconds.toFixed(1)} s`; } catch (error) { detail = `ffprobe failed: ${String(error?.message ?? error).split('\n')[0]}`; }
    record(`video ${entry.video}.webm runs ${MAX_VIDEO_SECONDS} s or less`, seconds > 5 && seconds <= MAX_VIDEO_SECONDS, detail);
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
async function openChannel(page, spaceId) {
  await page.goto(`${base}/chat?space=${spaceId}`, { waitUntil: 'domcontentloaded' });
  // A reused session can be asked to sign in again (a rotated token): sign in and come back.
  await page.waitForFunction(() => document.querySelector('[data-chat-header]') || document.querySelector('#login-email'), null, { timeout: 60_000 });
  if (await page.locator('#login-email').isVisible()) {
    await signIn(page, fixture.people.riley.email);
    await page.goto(`${base}/chat?space=${spaceId}`, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForURL((url) => url.searchParams.get('space') === spaceId, { timeout: 30_000 });
  await page.locator('[data-chat-header]').waitFor({ timeout: 60_000 });
  await page.getByRole('heading', { name: CHANNEL }).first().waitFor({ timeout: 30_000 });
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const header = (page) => page.locator('[data-chat-header]');
const chip = (page) => page.getByRole('button', { name: 'Back to chat' });
const more = (page) => page.getByRole('button', { name: 'More channel actions' });
const sheet = (page) => page.getByRole('dialog', { name: 'Channel actions' });
async function menuEntries(page) {
  return sheet(page).locator('[role="menuitemradio"], [role="menuitem"], [role="separator"]').evaluateAll((els) => els.map((el) => {
    const role = el.getAttribute('role');
    const name = el.textContent?.trim() ?? '';
    // The member count is whatever the channel has; the order and the labels are what count here.
    return role === 'separator' ? '—' : role === 'menuitemradio' ? `${name}${el.getAttribute('aria-checked') === 'true' ? ' ✓' : ''}` : name.replace(/^Members \(\d+\)$/, 'Members (n)');
  }));
}
async function boxOf(locator) {
  const box = await locator.boundingBox();
  assert.ok(box, 'on screen');
  return box;
}
async function assertChatView(page, width, label) {
  assert.equal(await page.locator('[data-chat-tabs]').isVisible(), false, `${label}: no Chat/Docs tab row`);
  assert.equal(await chip(page).count(), 0, `${label}: no chip in Chat`);
  const row = await boxOf(header(page));
  assert.ok(row.height < 70, `${label}: the header is one row (${Math.round(row.height)} px)`);
  assert.ok(await noSideScroll(page), `${label}: no sideways scroll`);
  for (const name of ['Catch up on this space', 'More channel actions']) {
    const box = await boxOf(page.getByRole('button', { name }));
    assert.ok(box.width >= 44 && box.height >= 44 && box.x + box.width <= width + 0.5, `${label}: ${name} is a 44 px target on screen`);
  }
}
async function assertDocsView(page, width, label) {
  await chip(page).waitFor({ timeout: 15_000 });
  assert.equal((await chip(page).innerText()).trim(), 'Docs', `${label}: the chip reads "Docs"`);
  const name = await boxOf(page.getByRole('heading', { name: CHANNEL }).first());
  const c = await boxOf(chip(page));
  assert.ok(c.width >= 44 && c.height >= 44 && c.x + c.width <= width + 0.5, `${label}: the chip is a 44 px target on screen (${JSON.stringify(c)})`);
  assert.ok(Math.abs((c.y + c.height / 2) - (name.y + name.height / 2)) <= 2 && c.x >= name.x + name.width - 0.5, `${label}: the chip follows the name on its row`);
  const clip = await header(page).evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  assert.ok(clip.scroll <= clip.client, `${label}: the header clips nothing (${JSON.stringify(clip)})`);
  assert.ok(await noSideScroll(page), `${label}: no sideways scroll`);
  assert.equal(await page.locator('[data-chat-tabs]').isVisible(), false, `${label}: still no tab row`);
}

let exitCode = 0;
try {
  // ---- 0. Setup: #launch-crew with Riley in it and two messages from Jordan ----
  const jordanToken = await apiLogin(fixture.people.jordan.email);
  const made = await apiCall(jordanToken, 'POST', '/api/spaces', { name: CHANNEL, type: 'public' });
  assert.ok([200, 201].includes(made.status), `create #${CHANNEL}: ${made.status}`);
  const spaceId = made.body?.id ?? made.body?.space?.id;
  assert.ok(spaceId, `#${CHANNEL} has an id`);
  const added = await apiCall(jordanToken, 'POST', `/api/spaces/${spaceId}/members`, { user_id: fixture.people.riley.id });
  assert.ok([200, 201].includes(added.status), `add Riley: ${added.status}`);
  for (const content of ['Shuttle plan for Saturday is in the doc', 'Badge printing order goes out tomorrow']) {
    const posted = await apiCall(jordanToken, 'POST', `/api/messages/${spaceId}`, { content });
    assert.ok([200, 201].includes(posted.status), `post a message: ${posted.status}`);
  }
  record(`setup: #${CHANNEL} with Riley in it and two messages from Jordan`, true);

  // Sign Riley in once (no video), then reuse the session.
  {
    const context = await newContext({ theme: 'light' });
    const page = await context.newPage();
    watch(page, 'riley-sign-in');
    await check(page, 'Riley signs in', async () => {
      await signIn(page, fixture.people.riley.email);
      await openChannel(page, spaceId);
    });
    signedIn = await context.storageState();
    await context.close();
  }

  // ---- 1. Phone, 390 px, light and dark (light is the video) ----
  for (const theme of ['light', 'dark']) {
    const context = await newContext({ theme, video: theme === 'light' ? 'phone-light-chat-docs-switch' : null });
    const page = await context.newPage();
    watch(page, `riley-phone-${theme}`);
    const p = theme === 'light' ? '' : '-dark';
    await check(page, `phone ${theme} 390: the Chat view has no Chat/Docs tab row`, async () => {
      await caption(page, `#${CHANNEL} on a phone: no Chat/Docs tab row`);
      await openChannel(page, spaceId);
      await assertChatView(page, 390, `${theme} 390`);
      await hold(page);
      await shot(page, `0${theme === 'light' ? 1 : 5}-phone-${theme}-chat-no-tab-row`);
    });
    await check(page, `phone ${theme} 390: More lists Chat ✓, Docs, then Members and Mute`, async () => {
      await caption(page, 'More: the views first, then Members and Mute');
      await more(page).click();
      await sheet(page).waitFor();
      const entries = await menuEntries(page);
      assert.deepEqual(entries, ['Chat ✓', 'Docs', '—', 'Members (n)', 'Mute channel']);
      for (const name of ['Chat', 'Docs']) {
        const box = await boxOf(sheet(page).getByRole('menuitemradio', { name }));
        assert.ok(box.height >= 44, `${name} is a 44 px target`);
      }
      await hold(page);
      await shot(page, `0${theme === 'light' ? 2 : 6}-phone-${theme}-more-menu-chat-checked`);
      return entries.join(' | ');
    });
    await check(page, `phone ${theme} 390: picking Docs opens Docs and a "Docs" chip follows the name`, async () => {
      await caption(page, 'Pick Docs: the Docs view, with a "Docs" chip after the name');
      await sheet(page).getByRole('menuitemradio', { name: 'Docs' }).click();
      await sheet(page).waitFor({ state: 'hidden' });
      await assertDocsView(page, 390, `${theme} 390`);
      await hold(page);
      await shot(page, `0${theme === 'light' ? 3 : 7}-phone-${theme}-docs-with-chip`);
    });
    await check(page, `phone ${theme} 390: in Docs, More shows Docs checked`, async () => {
      await more(page).click();
      await sheet(page).waitFor();
      const entries = await menuEntries(page);
      assert.deepEqual(entries, ['Chat', 'Docs ✓', '—', 'Members (n)', 'Mute channel']);
      await hold(page, 900);
      if (theme === 'light') await shot(page, '03b-phone-light-more-menu-docs-checked');
      await page.keyboard.press('Escape');
      await sheet(page).waitFor({ state: 'hidden' });
      return entries.join(' | ');
    });
    await check(page, `phone ${theme} 390: the chip goes back to Chat`, async () => {
      await caption(page, 'Tap the chip: back to Chat');
      await chip(page).click();
      await chip(page).waitFor({ state: 'detached' });
      await assertChatView(page, 390, `${theme} 390 after the chip`);
      await page.getByText('Badge printing order goes out tomorrow').first().waitFor({ timeout: 15_000 });
      await hold(page);
      await shot(page, `0${theme === 'light' ? 4 : 8}-phone-${theme}-back-to-chat`);
    });
    await finish(context, page);
  }

  // ---- 2. Phone, 360 px, dark: Docs with the chip clips nothing ----
  {
    const context = await newContext({ theme: 'dark', width: 360 });
    const page = await context.newPage();
    watch(page, 'riley-phone-360');
    await check(page, 'phone dark 360: Docs with the chip clips nothing; the chip goes back to Chat', async () => {
      await openChannel(page, spaceId);
      await assertChatView(page, 360, 'dark 360');
      await more(page).click();
      await sheet(page).waitFor();
      await sheet(page).getByRole('menuitemradio', { name: 'Docs' }).click();
      await sheet(page).waitFor({ state: 'hidden' });
      await assertDocsView(page, 360, 'dark 360');
      await shot(page, '09-phone-dark-360-docs-with-chip');
      await chip(page).click();
      await chip(page).waitFor({ state: 'detached' });
    });
    await finish(context, page);
  }

  // ---- 3. Desktop, light: the inline tabs, unchanged ----
  {
    const context = await newContext({ theme: 'light', phone: false });
    const page = await context.newPage();
    watch(page, 'riley-desktop');
    await check(page, 'desktop light 1440: the Chat/Docs tabs are inline beside the name, More is hidden, no chip', async () => {
      await openChannel(page, spaceId);
      const row = await boxOf(header(page));
      assert.equal(Math.round(row.height), 48, 'one 48 px row');
      const name = await boxOf(page.getByRole('heading', { name: CHANNEL }).first());
      const chatTab = await boxOf(page.getByRole('tab', { name: 'Chat' }));
      assert.ok(Math.abs((chatTab.y + chatTab.height / 2) - (name.y + name.height / 2)) <= 2 && chatTab.x > name.x + name.width, 'the tabs follow the name on its row');
      assert.equal(await page.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected'), 'true');
      assert.equal(await more(page).isVisible(), false, 'More is hidden');
      await shot(page, '10-desktop-light-inline-tabs');
      await page.getByRole('tab', { name: 'Docs' }).click();
      assert.equal(await page.getByRole('tab', { name: 'Docs' }).getAttribute('aria-selected'), 'true');
      assert.equal(await chip(page).isVisible(), false, 'no chip on a desktop');
      await page.getByRole('tab', { name: 'Chat' }).click();
    });
    await finish(context, page);
  }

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
