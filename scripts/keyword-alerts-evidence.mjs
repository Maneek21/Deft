// Browser evidence for keyword alerts (#851). In a made-up workspace, Pia Park
// opens Settings -> Profile, reads the Keyword alerts hint and saves
// "invoice, go live". Jordan Vale, who saved "invoice" himself, writes in
// #launch-room a message using "Invoice", typed with angle brackets and an
// ampersand, then one using "go live". Pia's Inbox shows a needs-you row for
// each, with the message's text exactly as typed; Jordan, the sender, gets no
// row for his own message; Tia Chen, in the room with no keywords, gets no
// keyword alert. Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-keyword-alerts-evidence.ts).
//
// Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails. No
// sign-in, token or cookie is written out.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_KEYWORD_FIXTURE_PATH;
const output = process.env.DEFT_KEYWORD_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { jordan, pia, tia } = fixture.people;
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
const HINT = 'Comma separated. A message in a channel you\'re in that uses one of these words or phrases alerts you. Muted channels stay silent.';
const invoiceTitle = `${jordan.name} said "invoice" in #${fixture.spaceName}`;
const goLiveTitle = `${jordan.name} said "go live" in #${fixture.spaceName}`;
const goLiveWords = 'We go live on Friday at noon';
// What the Inbox stores: the message's plain text, HTML-escaped once (the web reads a body as HTML once).
const escapeOnce = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const ids = {};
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


/** A person's Inbox items for message `messageId` (a keyword alert is a needs-you item on the message). */
function inboxItems(userId, messageId) {
  return query(`SELECT id, kind, lane, title, body FROM attention_items
    WHERE org_id=$1 AND user_id=$2 AND source_type='message' AND source_id=$3`, [fixture.orgId, userId, messageId]);
}

/** Keyword-alert notifications about message `messageId`, by recipient. */
function keywordNotifications(messageId) {
  return query(`SELECT user_id, title, body FROM notifications
    WHERE org_id=$1 AND metadata->>'message_id'=$2 AND metadata->>'keyword_alert'='true'`, [fixture.orgId, messageId]);
}

/** Waits for Pia's Inbox item for `messageId`. */
async function piasItem(messageId, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await inboxItems(pia.id, messageId);
    if (rows.length > 0) return rows;
    if (Date.now() > deadline) throw new Error('the keyword alert never reached Pia');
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
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/messages/${fixture.spaceId}`),
    composer.press('Enter'),
  ]);
  const posted = await response.json().catch(() => ({}));
  return { status: response.status(), id: posted.id ?? null, content: String(posted.content ?? '') };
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

  await journey('keyword-alerts', {}, async (page) => {
    // 1. Pia saves her keywords in Settings -> Profile.
    await caption(page, `${pia.name} opens Settings → Profile → Keyword alerts`);
    await signIn(page, pia);
    await page.goto(`${base}/settings/profile`, { waitUntil: 'domcontentloaded' });
    // Keyword alerts live under the page's "Availability & notifications" section.
    await page.getByRole('navigation', { name: 'Profile settings sections' }).getByRole('button', { name: 'Availability & notifications' }).click();
    const field = page.getByPlaceholder('launch, buyer, blocker, invoice');
    await field.waitFor();
    await page.getByText(HINT).first().waitFor();
    check('Settings → Profile shows the Keyword alerts hint word for word', (await pageText(page)).includes(HINT), HINT);
    check('The old hint ("These add attention…") is gone', !(await pageText(page)).includes('These add attention'));
    await field.scrollIntoViewIfNeeded();
    await caption(page, `${pia.name} saves the keywords "${fixture.keywords}"`);
    await field.click();
    await field.fill('');
    await field.pressSequentially(fixture.keywords, { delay: 40 });
    const [saved] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'PATCH' && new URL(candidate.url()).pathname === '/api/auth/me'),
      page.getByRole('button', { name: /Save profile & preferences/ }).click(),
    ]);
    check('Saving the profile succeeds (200)', saved.status() === 200, String(saved.status()));
    await page.getByText('Profile saved').first().waitFor();
    const [prefs] = await query('SELECT notification_preferences->\'keywords\' AS keywords FROM users WHERE id=$1', [pia.id]);
    check('Pia\'s saved keywords are "invoice" and "go live"', JSON.stringify(prefs.keywords) === JSON.stringify(['invoice', 'go live']), JSON.stringify(prefs.keywords));
    await field.scrollIntoViewIfNeeded();
    await shot(page, 'pia-saves-keywords');

    // 2. Jordan writes in the room; he saved "invoice" too.
    await caption(page, `In #${fixture.spaceName}, ${jordan.name} (who also saved "invoice") writes a message using "Invoice"`);
    await signIn(page, jordan);
    await page.goto(roomHref, { waitUntil: 'domcontentloaded' });
    const first = await sendFromComposer(page, fixture.words);
    ids.invoice = first.id;
    check('Jordan\'s message is saved (201)', first.status === 201 && Boolean(first.id), `${first.status} ${first.content.slice(0, 200)}`);
    await page.getByText(fixture.words).first().waitFor();
    await caption(page, `${jordan.name} writes a second message using the phrase "go live"`);
    const second = await sendFromComposer(page, goLiveWords);
    ids.goLive = second.id;
    check('Jordan\'s second message is saved (201)', second.status === 201 && Boolean(second.id), String(second.status));
    await page.getByText(goLiveWords).first().waitFor();
    await shot(page, 'jordan-writes-in-room');

    const [invoiceItem] = await piasItem(ids.invoice);
    check('Pia\'s Inbox item: needs-you, titled with the keyword and the room', invoiceItem.lane === 'needs_you' && invoiceItem.title === invoiceTitle, JSON.stringify(invoiceItem));
    check('Its stored text is the message\'s text, escaped once, no markup', invoiceItem.body === escapeOnce(fixture.words), JSON.stringify(invoiceItem));
    const [goLiveItem] = await piasItem(ids.goLive);
    check('The phrase "go live" alerts Pia too', goLiveItem.lane === 'needs_you' && goLiveItem.title === goLiveTitle && goLiveItem.body === goLiveWords, JSON.stringify(goLiveItem));
    const jordansItems = [...await inboxItems(jordan.id, ids.invoice), ...await inboxItems(jordan.id, ids.goLive)];
    check('Jordan, the sender, has no Inbox item for his own messages (his "invoice" keyword included)', jordansItems.length === 0, JSON.stringify(jordansItems));
    const invoiceAlerts = await keywordNotifications(ids.invoice);
    check('The "invoice" message gave exactly one keyword alert, to Pia', invoiceAlerts.length === 1 && invoiceAlerts[0].user_id === pia.id, JSON.stringify(invoiceAlerts.map((row) => row.user_id === pia.id ? 'pia' : row.user_id === jordan.id ? 'jordan' : 'other')));

    // 3. Pia's Inbox.
    await caption(page, `${pia.name}'s Inbox: a needs-you row for each message, with the text as ${jordan.name} typed it`);
    await signIn(page, pia);
    const piaText = await needsYouText(page);
    check(`Pia's Needs-you list shows "${invoiceTitle}" with the text exactly as typed`, piaText.includes(invoiceTitle) && piaText.includes(fixture.words), piaText.slice(0, 800));
    check('The row never shows markup or entities', !/&lt;|&amp;|<p>|<\/p>/.test(piaText), piaText.slice(0, 800));
    check(`Pia's Needs-you list shows "${goLiveTitle}" with its text`, piaText.includes(goLiveTitle) && piaText.includes(goLiveWords), piaText.slice(0, 800));
    await shot(page, 'pia-inbox-keyword-rows');

    // 4. Jordan's Inbox.
    await caption(page, `${jordan.name}'s Inbox: no row for his own message, though he saved "invoice"`);
    await signIn(page, jordan);
    const jordanText = await needsYouText(page);
    check('Jordan\'s Needs-you list has no keyword row and no row with his message', !jordanText.includes(' said "') && !jordanText.includes(fixture.words), jordanText.slice(0, 800));
    await shot(page, 'jordan-inbox-no-row');
  });

  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, pia);
    const text = await needsYouText(page);
    check('Phone: Pia\'s Inbox row shows the text', text.includes(invoiceTitle) && text.includes(fixture.words), text.slice(0, 400));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-pia-inbox');
  });

  await journey('inbox-tia', { video: false }, async (page) => {
    const tiaAlerts = (await keywordNotifications(ids.invoice)).concat(await keywordNotifications(ids.goLive)).filter((row) => row.user_id === tia.id);
    check('Tia, in the room with no keywords, gets no keyword alert', tiaAlerts.length === 0, String(tiaAlerts.length));
    await signIn(page, tia);
    const text = await needsYouText(page);
    check('Tia\'s Needs-you list has no keyword row', !text.includes(invoiceTitle) && !text.includes(goLiveTitle), text.slice(0, 400));
    await shot(page, 'tia-inbox-no-keyword-row');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 851,
    messageIds: ids,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Keyword-alerts evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
