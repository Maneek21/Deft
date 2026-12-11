// Browser evidence for message search paging (#846), run on GitHub Actions only
// (.github/workflows/search-paging-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-search-paging-evidence.ts: Riley Moss is in
// #launch-crew (25 messages matching "launch") and not in the private
// #budget-room (4 more).
//
// Laptop, 1280 px, light (the video): Ctrl+K, "launch": the first 10 messages
// and "Show more messages"; the arrow keys reach the row and Enter loads the
// rest: all 25, the row gone, none from #budget-room.
// Phone, 390 px, dark: the same with a tap on "Show more messages".
// API: Riley's every page lists the 25 once; Jordan's lists all 29.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_SEARCH_EVIDENCE_FIXTURE;
const output = process.env.DEFT_SEARCH_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_SEARCH_EVIDENCE_FIXTURE and DEFT_SEARCH_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 40;
const HOLD_MS = 1500;
const CAPTION_ID = 'deft-evidence-caption';
const SHOW_MORE = 'Show more messages';
const crewNotes = Array.from({ length: 25 }, (_, i) => `Launch checklist item ${25 - i}`);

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

// ---------- the API ----------
async function apiLogin(email) {
  const res = await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: fixture.password }),
  });
  const body = await res.json().catch(() => null);
  assert(res.ok && body?.accessToken, `API sign-in for ${email.split('@')[0]} answered ${res.status}`);
  return body.accessToken;
}
async function apiGet(token, route) {
  const res = await fetch(`${apiBase}${route}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body };
}
/** Every message a person's search for "launch" lists: the first page, then every next page of 7. */
async function walk(token) {
  const first = await apiGet(token, '/api/search?q=launch');
  assert.equal(first.status, 200, `search answered ${first.status}`);
  const rows = [...first.body.messages];
  let cursor = first.body.messages_next_cursor;
  for (let pages = 0; cursor; pages += 1) {
    assert.ok(pages < 20, 'paging ends');
    const next = await apiGet(token, `/api/search/messages?q=launch&limit=7&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.status, 200, `page answered ${next.status}`);
    rows.push(...next.body.messages);
    cursor = next.body.next_cursor;
  }
  return { firstPage: first.body.messages.length, rows };
}

// ---------- browsers ----------
const browser = await chromium.launch({ headless: true, slowMo: 150 });
const contexts = [];
let signedIn = null;
async function newContext({ theme = 'light', phone = false, video = null } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 860 };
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
async function openApp(page) {
  await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features') && !document.querySelector('#login-email'), null, { timeout: 60_000 })
    .catch(async () => {
      await signIn(page, fixture.people.riley.email);
      await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
    });
  await page.waitForTimeout(1500);
}
const input = (page) => page.getByPlaceholder('Search anything...');
const moreButton = (page) => page.getByRole('button', { name: SHOW_MORE });
async function openPaletteAndSearch(page) {
  await page.keyboard.press('Control+K');
  await input(page).waitFor({ timeout: 15_000 });
  await input(page).fill('launch');
  await page.getByText('Launch checklist item 25', { exact: true }).waitFor({ timeout: 30_000 });
}
/** The message rows the palette lists, top to bottom. */
const listed = (page) => page.evaluate(() => Array.from(document.querySelectorAll('[data-index] span.flex-1'))
  .map((span) => (span.textContent ?? '').trim())
  .filter((text) => text.startsWith('Launch ')));
const selectedIsMore = (page) => page.evaluate(() => (document.querySelector('[data-more-messages]')?.getAttribute('style') ?? '').includes('var(--bg-hover)'));

let exitCode = 0;
try {
  // ---- 0. API: the read rules on every page ----
  const rileyToken = await apiLogin(fixture.people.riley.email);
  const jordanToken = await apiLogin(fixture.people.jordan.email);
  await check(null, 'API: Riley\'s search lists 10 first, then pages to all 25 #launch-crew messages, each once, none from #budget-room', async () => {
    const { firstPage, rows } = await walk(rileyToken);
    assert.equal(firstPage, 10);
    assert.deepEqual(rows.map((m) => m.content), crewNotes);
    assert.ok(rows.every((m) => m.space_id === fixture.spaces.crew));
    return `${firstPage} then ${rows.length}`;
  });
  await check(null, 'API: Jordan (in both rooms) pages to all 29, each once', async () => {
    const { rows } = await walk(jordanToken);
    assert.equal(rows.length, 29);
    assert.equal(new Set(rows.map((m) => m.id)).size, 29);
    return `${rows.length}`;
  });

  // Sign Riley in once (no video), then reuse the session.
  {
    const context = await newContext();
    const page = await context.newPage();
    watch(page, 'riley-sign-in');
    await check(page, 'Riley signs in', async () => { await signIn(page, fixture.people.riley.email); });
    signedIn = await context.storageState();
    await context.close();
  }

  // ---- 1. Laptop, 1280 px, light, the keyboard (the video) ----
  {
    const context = await newContext({ video: 'laptop-light-show-more-keyboard' });
    const page = await context.newPage();
    watch(page, 'riley-laptop');
    await check(page, 'laptop light 1280: "launch" lists the first 10 messages and "Show more messages"', async () => {
      await openApp(page);
      await caption(page, 'Ctrl+K, "launch": the first 10 messages, then "Show more messages"');
      await openPaletteAndSearch(page);
      await moreButton(page).waitFor();
      assert.deepEqual(await listed(page), crewNotes.slice(0, 10));
      await moreButton(page).scrollIntoViewIfNeeded();
      await hold(page);
      await shot(page, '01-laptop-light-first-10-show-more');
    });
    await check(page, 'laptop light 1280: the arrow keys reach "Show more messages"; Enter lists all 25 and the row goes', async () => {
      await caption(page, 'Arrow down to "Show more messages", then Enter');
      for (let i = 0; i < 30 && !(await selectedIsMore(page)); i += 1) await input(page).press('ArrowDown');
      assert.ok(await selectedIsMore(page), 'the row is selected');
      await hold(page, 900);
      await shot(page, '02-laptop-light-show-more-selected');
      await input(page).press('Enter');
      await page.getByText('Launch checklist item 1', { exact: true }).waitFor({ timeout: 15_000 });
      assert.deepEqual(await listed(page), crewNotes);
      assert.equal(await moreButton(page).count(), 0, 'no more to show');
      assert.equal(await page.getByText('Launch budget line', { exact: false }).count(), 0, 'nothing from #budget-room');
      await caption(page, 'All 25 from #launch-crew, none from the private #budget-room');
      await hold(page);
      await shot(page, '03-laptop-light-after-show-more');
      await page.locator('[data-index] span.flex-1', { hasText: 'Launch checklist item 1' }).last().scrollIntoViewIfNeeded();
      await hold(page, 900);
      await shot(page, '04-laptop-light-after-show-more-end-of-list');
      return '10 → 25';
    });
    await finish(context, page);
  }

  // ---- 2. Phone, 390 px, dark, a tap ----
  {
    const context = await newContext({ theme: 'dark', phone: true });
    const page = await context.newPage();
    watch(page, 'riley-phone');
    await check(page, 'phone dark 390: the first 10 and "Show more messages"; a tap lists all 25', async () => {
      await openApp(page);
      await openPaletteAndSearch(page);
      await moreButton(page).waitFor();
      assert.deepEqual(await listed(page), crewNotes.slice(0, 10));
      await moreButton(page).scrollIntoViewIfNeeded();
      await shot(page, '05-phone-dark-first-10-show-more');
      await moreButton(page).tap();
      await page.getByText('Launch checklist item 1', { exact: true }).waitFor({ timeout: 15_000 });
      assert.deepEqual(await listed(page), crewNotes);
      assert.equal(await moreButton(page).count(), 0);
      assert.equal(await page.getByText('Launch budget line', { exact: false }).count(), 0);
      await shot(page, '06-phone-dark-after-show-more');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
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
