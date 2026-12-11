// Browser evidence for #886: a notification that arrives while Deft is open pops up in the app. In a made-up
// workspace, Lee Park works in Tasks while Ana Reyes writes in #dock-room (Lee hears every message there):
// - a pop-up shows with who and where, and its text, in a polite live region; the browser alert for it, at the
//   time it would leave, is held because Lee saw it here, while Max Ortiz (no tab open) gets his alert as before;
// - five arrivals make three cards and "+2 more"; a click opens the message; dismiss closes a card; the rest fade;
// - nothing pops up for Lee's own message, or while Lee is on Do Not Disturb (the Inbox still gets the @all);
// - dark theme and phone width.
// Runs on GitHub Actions only, against a made-up workspace (apps/api/test/fixtures/seed-notification-toast-evidence.ts).
// The alert is checked with the product's own delivery functions (apps/api/test/fixtures/hold-toast-alert.ts): a
// headless browser has no phone. Every screenshot is taken only after what it shows has been checked. summary.json
// lists each check; the process exits non-zero if one fails. No sign-in, token or cookie is written out.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_TOAST_FIXTURE_PATH;
const output = process.env.DEFT_TOAST_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ana, lee, max } = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const VIDEO_SIZE = { width: 1080, height: 720 };
const SLOW_MO_MS = 120;
const HOLD_MS = 2000;
const CAPTION_READ_MS = 2400;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 120;
const roomTitle = `${ana.name} in #${fixture.spaceName}`;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const holds = {};
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`) });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};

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

/** One call to the API as the person signed in on this page. Answers the status and JSON. */
function apiCall(page, method, route, body) {
  return page.evaluate(async ({ apiBase, method, route, body }) => {
    const response = await fetch(apiBase + route, {
      method, credentials: 'include',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${localStorage.getItem('deft-access-token') ?? ''}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }, { apiBase, method, route, body });
}

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

/** A person's notifications about message `messageId`. */
function noticesFor(userId, messageId) {
  return query(`SELECT id, type, metadata FROM notifications WHERE org_id=$1 AND user_id=$2 AND metadata->>'message_id'=$3`,
    [fixture.orgId, userId, messageId]);
}

/** Polls `read` until `ok` holds or `wait` ms pass; answers the last value. */
async function until(read, ok, wait) {
  const deadline = Date.now() + wait;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() >= deadline) return value;
    await sleep(500);
  }
}

/** Ana posts `content` in #dock-room. Answers the saved message id. */
async function anaPosts(anaPage, content) {
  const sent = await apiCall(anaPage, 'POST', `/api/messages/${fixture.spaceId}`, { content });
  check(`Ana's message "${content}" is saved (201)`, sent.status === 201 && sent.data?.id, String(sent.status));
  return sent.data.id;
}

const toasts = (page) => page.locator('[data-notification-toast]');
const toastWith = (page, text) => toasts(page).filter({ hasText: text });

/** What the product does with the browser alert for `notificationId` when it would leave now. */
function holdResult(notificationId) {
  const run = spawnSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/hold-toast-alert.ts', fixture.orgId, notificationId], {
    encoding: 'utf8', env: process.env,
  });
  const line = (run.stdout ?? '').split('\n').find((entry) => entry.startsWith('RESULT '));
  if (run.status !== 0 || !line) throw new Error(`alert check failed: ${(run.stderr ?? '').slice(-400)}`);
  return JSON.parse(line.slice('RESULT '.length));
}

/** Shows the alert outcome as a card, so the screenshot shows what the product did. */
async function showOutcome(page, heading, lines) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#e5e7eb;font-family:system-ui,sans-serif">
    <div style="max-width:520px;margin:48px auto;padding:0 16px">
      <p id="h" style="color:#334155;font-size:14px;margin:0 0 12px"></p>
      <div id="c" style="background:#fff;border-radius:16px;padding:14px 16px;box-shadow:0 6px 24px rgba(0,0,0,.15);font-size:14px;color:#0f172a;line-height:1.6"></div>
      <p style="color:#64748b;font-size:12px;margin-top:12px">Checked with the product's own alert functions at the time the alert would leave (the browser here has no phone).</p>
    </div></body></html>`);
  await page.evaluate(({ heading, lines }) => {
    document.getElementById('h').textContent = heading;
    const card = document.getElementById('c');
    for (const text of lines) { const row = document.createElement('div'); row.textContent = text; card.appendChild(row); }
  }, { heading, lines });
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function context({ video = false, viewport = DESKTOP, theme = 'light' } = {}) {
  const made = await browser.newContext({
    viewport, locale: 'en-US',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO_SIZE } } : {}),
  });
  made.setDefaultTimeout(60_000);
  made.setDefaultNavigationTimeout(120_000);
  await made.addInitScript((value) => { try { if (!localStorage.getItem('deft-theme')) localStorage.setItem('deft-theme', value); } catch { /* storage not ready */ } }, theme);
  await made.addInitScript(() => {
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
  return made;
}

function watch(page, name) {
  page.on('domcontentloaded', () => {
    const text = captionText.get(page);
    if (text !== undefined) void applyCaption(page, text);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
}

const tasksHref = `${base}/tasks`;
const roomHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
let failed = null;
let anaContext;
try {
  // Ana writes from her own browser, unrecorded.
  anaContext = await context();
  const anaPage = await anaContext.newPage();
  watch(anaPage, 'ana');
  await signIn(anaPage, ana);

  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  {
    const warm = await context();
    const page = await warm.newPage();
    await signIn(page, max);
    for (const url of [tasksHref, roomHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
    await warm.close();
  }

  // 1. The first pop-up, and what happens to its browser alert (unrecorded: the alert checks take a while).
  {
    const made = await context();
    const page = await made.newPage();
    watch(page, 'alert');
    await signIn(page, lee);
    await page.goto(tasksHref, { waitUntil: 'domcontentloaded' });
    await page.getByRole('region', { name: 'Notifications' }).waitFor({ state: 'attached' });
    await page.waitForTimeout(2000);
    const first = await anaPosts(anaPage, 'Crates moved to dock 4');
    const card = toastWith(page, 'Crates moved to dock 4');
    await card.waitFor();
    check(`The pop-up names who and where ("${roomTitle}") with the message`, (await card.textContent()).includes(roomTitle), await card.textContent());
    check('The pop-ups are in a polite live region named "Notifications"',
      (await page.getByRole('region', { name: 'Notifications' }).getAttribute('aria-live')) === 'polite');
    const [leeNotice] = await noticesFor(lee.id, first);
    check('Lee has the notification (the Inbox gets it as before)', Boolean(leeNotice), JSON.stringify(leeNotice ?? null));
    const marked = await until(async () => (await query('SELECT metadata->>\'shown_in_app_at\' AS at FROM notifications WHERE id=$1', [leeNotice.id]))[0], (row) => Boolean(row?.at), 10_000);
    check('The app told the server Lee saw it here (a visible, focused tab)', Boolean(marked?.at), JSON.stringify(marked));
    const [maxNotice] = await noticesFor(max.id, first);
    check('Max has the same notification, with no tab open', Boolean(maxNotice) && !maxNotice.metadata?.shown_in_app_at, JSON.stringify(maxNotice ?? null));
    await until(() => query(`SELECT 1 FROM attention_items WHERE org_id=$1 AND metadata->>'legacy_notification_id' = ANY($2::text[])`,
      [fixture.orgId, [leeNotice.id, maxNotice.id]]), (rows) => rows.length === 2, 60_000);
    holds.lee = holdResult(leeNotice.id);
    check('Lee\'s browser alert, at the time it would leave, is held (shown_in_app); nothing is sent',
      holds.lee.result?.skipped === true && holds.lee.result?.reason === 'shown_in_app' && holds.lee.sent === 0 && holds.lee.state === 'open_unseen', JSON.stringify(holds.lee));
    holds.max = holdResult(maxNotice.id);
    check('Max\'s browser alert, not shown in any app, is sent as before',
      holds.max.result?.skipped !== true && holds.max.sent === 1, JSON.stringify(holds.max));
    await shot(page, 'first-pop-up-light');
    await showOutcome(page, 'The browser alert for "Crates moved to dock 4"', [
      `Lee Park (saw it as a pop-up in a focused tab): ${holds.lee.result.reason}, ${holds.lee.sent} sent; Inbox item still unseen`,
      `Max Ortiz (no tab open): sent (${holds.max.sent})`,
    ]);
    await shot(page, 'alert-held-for-lee-sent-for-max');
    await made.close();
  }

  // 2. The recorded journey: the stack, open, dismiss, fade, own message, Do Not Disturb, dark, phone.
  {
    const made = await context({ video: true });
    const page = await made.newPage();
    watch(page, 'toast');
    const startedAt = Date.now();
    try {
      await signIn(page, lee);
      await page.goto(tasksHref, { waitUntil: 'domcontentloaded' });
      await page.getByRole('region', { name: 'Notifications' }).waitFor({ state: 'attached' });
      // Each card fades 6 s after it arrives, so every step below starts with fresh messages and checks at once.
      await caption(page, `${lee.name} is in Tasks. ${ana.name} posts five messages in #${fixture.spaceName}`);
      for (const words of ['Gate code changed to 4471', 'The forklift is back', 'Lunch moves to 1pm', 'Truck arrives at 3', 'Dock 2 is clear']) {
        await anaPosts(anaPage, words);
      }
      await toastWith(page, 'Dock 2 is clear').waitFor();
      await page.getByRole('button', { name: '+2 more' }).waitFor();
      const titles = await toasts(page).evaluateAll((nodes) => nodes.map((node) => node.textContent));
      check('Three pop-ups on screen, newest first, the other two as "+2 more"',
        titles.length === 3 && titles[0].includes('Dock 2 is clear') && titles[1].includes('Truck arrives at 3') && titles[2].includes('Lunch moves to 1pm'), JSON.stringify(titles));
      await page.waitForTimeout(800);
      await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); });
      await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-stack-of-three-and-more.png`) });
      await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); });
      screenshots.push('stack-of-three-and-more');
      await caption(page, 'At most three at once; the rest collapse into "+2 more". Left alone, they fade on their own');
      await page.mouse.move(10, 300);
      await page.getByRole('button', { name: '+2 more' }).waitFor({ state: 'detached', timeout: 15_000 });
      check('Left alone, all three faded on their own, and "+2 more" went with them', await toasts(page).count() === 0, String(await toasts(page).count()));

      await caption(page, 'Clicking a pop-up opens its message');
      const truck = await anaPosts(anaPage, 'A second truck arrives at 4');
      await toastWith(page, 'A second truck arrives at 4').getByRole('button', { name: /A second truck arrives at 4/ }).click();
      await page.waitForURL((url) => url.pathname === '/chat' && url.searchParams.get('message') === truck);
      check('The click opened #dock-room at that message', new URL(page.url()).searchParams.get('message') === truck, page.url());
      await page.getByText('A second truck arrives at 4').first().waitFor();
      check('The opened pop-up is gone', await toastWith(page, 'A second truck arrives at 4').count() === 0);

      await caption(page, 'The × dismisses a pop-up');
      await page.goto(tasksHref, { waitUntil: 'domcontentloaded' });
      await page.getByRole('region', { name: 'Notifications' }).waitFor({ state: 'attached' });
      await page.waitForTimeout(1500);
      await anaPosts(anaPage, 'Forklift keys are in the office');
      const keys = toastWith(page, 'Forklift keys are in the office');
      await keys.waitFor();
      await keys.getByRole('button', { name: 'Dismiss notification' }).click();
      check('Dismissed', await toastWith(page, 'Forklift keys are in the office').count() === 0);

      await caption(page, `${lee.name}'s own message makes no pop-up`);
      const own = await apiCall(page, 'POST', `/api/messages/${fixture.spaceId}`, { content: 'On my way to dock 4' });
      check('Lee\'s own message is saved (201)', own.status === 201, String(own.status));
      await page.waitForTimeout(3500);
      check('No pop-up for Lee\'s own message', await toasts(page).count() === 0, String(await toasts(page).count()));

      await caption(page, `${lee.name} turns Do Not Disturb on; ${ana.name} posts an @all: no pop-up, but it is in the Inbox`);
      const dnd = await apiCall(page, 'PATCH', '/api/users/dnd', { enabled: true });
      check('Lee turns Do Not Disturb on (200)', dnd.status === 200, String(dnd.status));
      await page.waitForTimeout(1500);
      const all = await anaPosts(anaPage, '@all the dock closes at 5 today');
      const dndNotice = await until(() => noticesFor(lee.id, all), (rows) => rows.length > 0, 10_000);
      check('The @all reaches Lee\'s Inbox on Do Not Disturb (a mention)', dndNotice.length === 1 && dndNotice[0].type === 'mention', JSON.stringify(dndNotice.map((row) => row.type)));
      await page.waitForTimeout(3500);
      check('No pop-up on Do Not Disturb', await toasts(page).count() === 0, String(await toasts(page).count()));
      const [dndRow] = await query('SELECT metadata->>\'shown_in_app_at\' AS at FROM notifications WHERE id=$1', [dndNotice[0].id]);
      check('...and it is not marked as seen in the app, so its alert is left to Do Not Disturb', !dndRow.at, JSON.stringify(dndRow));
      await shot(page, 'do-not-disturb-no-pop-up');
      const off = await apiCall(page, 'PATCH', '/api/users/dnd', { enabled: false });
      check('Lee turns Do Not Disturb off (200)', off.status === 200, String(off.status));

      await caption(page, 'Dark theme');
      await page.evaluate(() => localStorage.setItem('deft-theme', 'dark'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('region', { name: 'Notifications' }).waitFor({ state: 'attached' });
      await page.waitForTimeout(1500);
      await anaPosts(anaPage, 'Night shift starts at 8');
      await toastWith(page, 'Night shift starts at 8').waitFor();
      check('The page is dark', await page.evaluate(() => document.documentElement.classList.contains('dark')));
      await shot(page, 'pop-up-dark');

      await caption(page, 'Phone width');
      await page.evaluate(() => localStorage.setItem('deft-theme', 'light'));
      await page.setViewportSize(PHONE);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('region', { name: 'Notifications' }).waitFor({ state: 'attached' });
      await page.waitForTimeout(1500);
      await anaPosts(anaPage, 'Pallets for bay 7 are wrapped and ready to go out');
      const phoneCard = toastWith(page, 'Pallets for bay 7');
      await phoneCard.waitFor();
      const box = await phoneCard.boundingBox();
      check('Phone: the pop-up is the width less 16px a side, inside the screen',
        box && Math.abs(box.width - (PHONE.width - 32)) <= 1 && box.x >= 0 && box.y + box.height <= PHONE.height, JSON.stringify(box));
      check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await shot(page, 'pop-up-phone');

      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: 'videos/notification-toast.webm', seconds });
      check(`Video runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds of real steps`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
    } catch (error) {
      await page.screenshot({ path: path.join(output, 'failure-toast.png'), fullPage: true }).catch(() => undefined);
      console.log('URL', page.url());
      throw error;
    } finally {
      const recording = page.video();
      await made.close();
      if (recording) await recording.saveAs(path.join(output, 'videos', 'notification-toast.webm')).catch(() => undefined);
    }
  }
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await anaContext?.close().catch(() => undefined);
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 886, holds,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Notification pop-up evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
