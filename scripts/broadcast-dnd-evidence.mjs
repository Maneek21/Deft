// Browser evidence for #876: an @all reaches someone on Do Not Disturb like a
// tag. In a made-up workspace, Pia Park has #launch-room on "Mentions only"
// and turns Do Not Disturb on in Settings -> Profile. Jordan Vale posts an
// ordinary message, then an @all, from the composer. Pia's Inbox shows the
// @all as a needs-you row with its text (the ordinary post tells her nothing),
// and the browser alert for it, sent at the time it would leave, is held by Do
// Not Disturb: nothing is sent. Tia Chen, on Do Not Disturb with the room
// muted, gets nothing. Kay Lund, on Do Not Disturb and watching the keyword
// "gate", gets the keyword alert alone. Runs on GitHub Actions only, against a
// made-up workspace (apps/api/test/fixtures/seed-broadcast-dnd-evidence.ts).
//
// The alert is checked with the product's own delivery functions
// (apps/api/test/fixtures/hold-broadcast-alert.ts): a headless browser has no
// phone. Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails. No
// sign-in, token or cookie is written out.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_BROADCAST_FIXTURE_PATH;
const output = process.env.DEFT_BROADCAST_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { jordan, pia, tia, kay } = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 120;
const roomTitle = `${jordan.name} in #${fixture.spaceName}`;
const broadcastText = fixture.broadcast;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const ids = {};
let hold = null;
let sentHow = null;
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
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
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

/** One call to the API as the person signed in on this page, the way the app's own client sends it. Answers the status and JSON. */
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
  return query(`SELECT id, type, title, body, metadata FROM notifications
    WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE '%' || $3 || '%')`, [fixture.orgId, userId, messageId]);
}

/** A person's Inbox items for message `messageId`, once the product's workers have made them. */
async function inboxItems(userId, messageId, { wait = 0 } = {}) {
  const deadline = Date.now() + wait;
  for (;;) {
    const rows = await query(`SELECT id, kind, lane, title, body FROM attention_items
      WHERE org_id=$1 AND user_id=$2 AND source_type='message' AND source_id=$3`, [fixture.orgId, userId, messageId]);
    if (rows.length > 0 || Date.now() >= deadline) return rows;
    await sleep(1000);
  }
}

/** The person's Needs-you list, as text. */
async function needsYouText(page) {
  await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Needs you/ }).waitFor();
  await page.waitForTimeout(1500);
  return pageText(page);
}

/** Jordan sends `words` from the #launch-room composer, as a person types it. Answers the saved message. */
async function sendFromComposer(page, words) {
  const composer = page.getByRole('textbox', { name: `Message #${fixture.spaceName}` });
  await composer.waitFor();
  await composer.click();
  await composer.pressSequentially(words, { delay: 25 });
  await page.keyboard.press('Escape').catch(() => undefined); // close a suggestion menu, if one opened
  await composer.click();
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/messages/${fixture.spaceId}`),
    composer.press('Enter'),
  ]);
  const posted = await response.json().catch(() => ({}));
  return { status: response.status(), id: posted.id ?? null, content: String(posted.content ?? '') };
}

/** What the product does with Pia's browser alert for `itemId` when it would leave now. */
function holdResult(itemId) {
  const run = spawnSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/hold-broadcast-alert.ts', fixture.orgId, itemId], {
    encoding: 'utf8', env: process.env,
  });
  const line = (run.stdout ?? '').split('\n').find((entry) => entry.startsWith('RESULT '));
  if (run.status !== 0 || !line) throw new Error(`alert check failed: ${(run.stderr ?? '').slice(-400)}`);
  return JSON.parse(line.slice('RESULT '.length));
}

/** Shows the alert outcome as a card, so the screenshot shows what the product did. */
async function showOutcome(page, heading, lines) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#e5e7eb;font-family:system-ui,sans-serif">
    <div style="max-width:460px;margin:48px auto;padding:0 16px">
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

async function journey(name, { video = true, viewport = DESKTOP } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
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
        bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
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
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds of real steps`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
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


const roomHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, tia);
    for (const url of [`${base}/settings/profile`, roomHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('broadcast-dnd', {}, async (page) => {
    // 1. Pia turns Do Not Disturb on.
    await caption(page, `${pia.name} (#${fixture.spaceName} on "Mentions only") turns Do Not Disturb on`);
    await signIn(page, pia);
    await page.goto(`${base}/settings/profile`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('navigation', { name: 'Profile settings sections' }).getByRole('button', { name: 'Availability & notifications' }).click();
    const dnd = page.getByRole('button', { name: 'Set DND' });
    await dnd.waitFor();
    await dnd.scrollIntoViewIfNeeded();
    const [set] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'PATCH' && new URL(candidate.url()).pathname === '/api/users/dnd'),
      dnd.click(),
    ]);
    check('Pia turns Do Not Disturb on (200)', set.status() === 200, String(set.status()));
    await page.getByText('DND enabled').first().waitFor();
    const [status] = await query('SELECT status_text FROM users WHERE id=$1', [pia.id]);
    check('Pia is on Do Not Disturb', status.status_text === 'Do Not Disturb', JSON.stringify(status));
    await shot(page, 'pia-turns-dnd-on');

    // 2. Jordan posts an ordinary message, then an @all.
    await caption(page, `In #${fixture.spaceName}, ${jordan.name} posts an ordinary message, then an @all`);
    await signIn(page, jordan);
    await page.goto(roomHref, { waitUntil: 'domcontentloaded' });
    const plain = await sendFromComposer(page, fixture.plain);
    ids.plain = plain.id;
    check('Jordan\'s ordinary message is saved (201)', plain.status === 201 && Boolean(plain.id), String(plain.status));
    await page.getByText(fixture.plain).first().waitFor();
    let all = await sendFromComposer(page, broadcastText);
    sentHow = 'composer';
    if (!(all.status === 201 && /(^|[\s>])@all\b/.test(all.content))) {
      // The composer turned "@all" into something else: send the same words over the API, as typed, and say so.
      const sent = await apiCall(page, 'POST', `/api/messages/${fixture.spaceId}`, { content: broadcastText });
      all = { status: sent.status, id: sent.data?.id ?? null, content: String(sent.data?.content ?? '') };
      sentHow = 'API (the composer did not keep @all as typed)';
    }
    ids.all = all.id;
    check(`Jordan's @all is saved (201), sent from the ${sentHow}`, all.status === 201 && /@all\b/.test(all.content), `${all.status} ${all.content.slice(0, 200)}`);
    await page.getByText('the yard gate is fixed').first().waitFor();
    await shot(page, 'jordan-posts-all');

    // 3. What reached whom.
    check('The ordinary message tells Pia nothing (Mentions only, Do Not Disturb)', (await noticesFor(pia.id, ids.plain)).length === 0);
    const piaNotices = await noticesFor(pia.id, ids.all);
    check('The @all reaches Pia once, as a mention, though she is on Do Not Disturb', piaNotices.length === 1 && piaNotices[0].type === 'mention', JSON.stringify(piaNotices.map((row) => row.type)));
    const [item] = await inboxItems(pia.id, ids.all, { wait: 60_000 });
    check('It is in Pia\'s Inbox as a needs-you item', Boolean(item) && item.lane === 'needs_you' && item.title === roomTitle, JSON.stringify(item ?? null));
    check('Tia (Do Not Disturb, room muted) hears nothing', (await noticesFor(tia.id, ids.all)).length === 0);
    const kayNotices = await noticesFor(kay.id, ids.all);
    check('Kay (Do Not Disturb, watching "gate") gets one notice: the keyword alert', kayNotices.length === 1 && kayNotices[0].metadata?.keyword_alert === true, JSON.stringify(kayNotices.map((row) => row.metadata?.keyword_alert ?? null)));

    // The browser alert leaves about 10 seconds after the item is made, before Pia opens her Inbox (an item she
    // has seen sends no alert at all), so it is checked now, at the time it would leave.
    hold = holdResult(item.id);
    check('Its browser alert, at the time it would leave, is held by Do Not Disturb, and nothing is sent',
      hold.result?.skipped === true && hold.result?.reason === 'do_not_disturb' && hold.sent === 0, JSON.stringify(hold));

    // 4. Pia's Inbox.
    await caption(page, `${pia.name}'s Inbox, on Do Not Disturb: the @all is there, with its text`);
    await signIn(page, pia);
    const piaText = await needsYouText(page);
    check(`Pia's Needs-you list shows "${roomTitle}" with the @all's text`, piaText.includes(roomTitle) && piaText.includes('the yard gate is fixed'), piaText.slice(0, 800));
    check('The ordinary message is not in Pia\'s Needs-you list', !piaText.includes(fixture.plain), piaText.slice(0, 800));
    await shot(page, 'pia-inbox-all-row');

    // 5. The browser alert is held (checked above, while the item was still unseen).
    await caption(page, 'Only the browser alert is held: Do Not Disturb keeps the Inbox item and sends nothing');
    await showOutcome(page, 'Pia\'s browser alert for the @all', [
      `Inbox item: in Needs you ("${roomTitle}")`,
      `Browser alert: held (${hold.result.reason}), ${hold.sent} sent`,
    ]);
    await shot(page, 'alert-held');

    // 6. Tia.
    await caption(page, `${tia.name}, on Do Not Disturb with the room muted: nothing`);
    await signIn(page, tia);
    const tiaText = await needsYouText(page);
    check('Tia\'s Needs-you list has no row for the @all', !tiaText.includes(roomTitle) && !tiaText.includes('the yard gate is fixed'), tiaText.slice(0, 600));
    await shot(page, 'tia-inbox-muted');
  });

  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, pia);
    const text = await needsYouText(page);
    check('Phone: Pia\'s Inbox row shows the @all', text.includes(roomTitle) && text.includes('the yard gate is fixed'), text.slice(0, 400));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-pia-inbox');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 876,
    messageIds: ids, sentHow, hold,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Broadcast Do Not Disturb evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
