// Browser evidence for #767: a reply in a thread tells the people who replied
// there before. In #site-crew, Ada started a thread and Ben and Eli replied
// earlier (Eli is on Do Not Disturb); Dev is in the channel but not in the
// thread. Cara replies through the app; Ben's Inbox shows her reply and opens
// the thread at it; Dev and Eli get nothing. Runs on GitHub Actions only,
// against a made-up workspace (apps/api/test/fixtures/seed-thread-reply-evidence.ts).
//
// One continuous captioned video (desktop, light) plus unrecorded shots: Ben's
// Inbox at phone width, and Dev's and Eli's Inboxes. Every screenshot is taken
// only after what it shows has been checked; the database is checked too.
// summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_THREAD_REPLY_FIXTURE_PATH;
const output = process.env.DEFT_THREAD_REPLY_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ada, ben, cara, dev, eli } = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const threadTitle = `${cara.name} replied in a thread in #${fixture.spaceName}`;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
let replyId = null;
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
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

/** Notices in the database for Cara's reply, by person. */
async function noticesForReply() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT user_id, type, title FROM notifications WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE '%message=' || $2 || '%')`,
      [fixture.orgId, replyId]);
    return rows;
  } finally { await client.end(); }
}

/** The person's Inbox, both tabs, as text. */
async function inboxText(page) {
  await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Needs you/ }).waitFor();
  await page.waitForTimeout(1500);
  const needsYou = await pageText(page);
  await page.getByRole('tab', { name: /Updates/ }).click();
  await page.waitForTimeout(1500);
  return `${needsYou} ${await pageText(page)}`;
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

const threadHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}&thread=${encodeURIComponent(fixture.parentId)}`;
let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, dev);
    for (const url of [threadHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('thread-reply-alerts', {}, async (page) => {
    await caption(page, `In #${fixture.spaceName}, ${ada.name} asked who can cover Friday. ${ben.name} and ${eli.name} replied earlier; ${eli.name} is on Do Not Disturb.`);
    await signIn(page, cara);
    await page.goto(threadHref, { waitUntil: 'domcontentloaded' });
    const composer = page.getByRole('textbox', { name: 'Reply...' });
    await composer.waitFor();
    await page.getByText('I can take Friday if someone covers Monday.').first().waitFor();
    check('Cara sees the thread with Ben\'s earlier reply', true);

    // 1. Cara replies through the app.
    await caption(page, `${cara.name} replies in the thread`);
    await composer.click();
    await composer.pressSequentially(fixture.reply, { delay: 25 });
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/messages/${fixture.spaceId}`),
      composer.press('Enter'),
    ]);
    const posted = await response.json().catch(() => ({}));
    replyId = posted.id ?? null;
    check('The reply is saved in the thread (201)', response.status() === 201 && posted.parent_id === fixture.parentId, `${response.status()} ${JSON.stringify(posted).slice(0, 300)}`);
    await shot(page, 'cara-replies-in-thread');

    // The database: Ben gets one thread notice; Dev and Eli none; Ada keeps her own notice.
    const notices = await noticesForReply();
    const forPerson = (who) => notices.filter((row) => row.user_id === who.id);
    check('Ben, an earlier replier, gets exactly one thread notice', forPerson(ben).length === 1 && forPerson(ben)[0].title === threadTitle, JSON.stringify(notices));
    check('Dev, in the channel but not in the thread, gets nothing', forPerson(dev).length === 0, JSON.stringify(notices));
    check('Eli, an earlier replier on Do Not Disturb, gets nothing', forPerson(eli).length === 0, JSON.stringify(notices));
    check('Ada, who started the thread, keeps her own "replied to your message" notice', forPerson(ada).length === 1
      && forPerson(ada)[0].title === `${cara.name} replied to your message`, JSON.stringify(notices));
    check('Cara is not told about her own reply', forPerson(cara).length === 0, JSON.stringify(notices));

    // 2. Ben's Inbox shows Cara's reply, and it opens the thread at the reply.
    await caption(page, `${ben.name} replied earlier, so his Inbox shows ${cara.name}'s reply`);
    await signIn(page, ben);
    const text = await inboxText(page);
    check(`Ben's Inbox: "${threadTitle}" with the reply text`, text.includes(threadTitle) && text.includes('Monday works for me'), text.slice(0, 600));
    await shot(page, 'ben-inbox-shows-reply');
    await caption(page, 'One click opens the thread at Cara\'s reply');
    // Diagnostics for the click-through: every thread read and console error after the click.
    const threadReads = [];
    const consoleLines = [];
    page.on('response', (r) => {
      const match = new URL(r.url()).pathname.match(/^\/api\/messages\/([^/]+)\/thread$/);
      if (match) threadReads.push(`${r.request().method()} ${match[1] === fixture.parentId ? 'parent' : match[1] === replyId ? 'reply' : 'other'} ${r.status()}`);
    });
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') consoleLines.push(m.text().slice(0, 200)); });
    const replyShown = () => page.getByText('Monday works for me.').first().waitFor({ timeout: 20000 }).then(() => true, () => false);
    await page.getByText(threadTitle).first().click();
    await page.waitForURL((url) => url.searchParams.get('thread') === fixture.parentId);
    const opened = await replyShown();
    check('The notice opens the thread with the reply (in-app navigation)',
      opened && new URL(page.url()).searchParams.get('message') === replyId,
      JSON.stringify({ url: page.url(), threadReads, console: consoleLines.slice(-6) }));
    if (!opened) {
      await shot(page, 'ben-click-lands-on-channel');
      await page.reload();
      check('The same link opens the thread on a fresh page load', await replyShown(), JSON.stringify({ threadReads, console: consoleLines.slice(-6) }));
    }
    await shot(page, 'ben-opens-thread');
  });

  // Ben's Inbox at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, ben);
    const text = await inboxText(page);
    check('Phone: Ben\'s Inbox shows the thread notice', text.includes(threadTitle), text.slice(0, 400));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-ben-inbox');
  });

  // Dev and Eli: nothing about the reply (unrecorded).
  for (const [who, why] of [[dev, 'in the channel, never replied'], [eli, 'replied earlier, on Do Not Disturb']]) {
    await journey(`inbox-${who.name.split(' ')[0].toLowerCase()}`, { video: false }, async (page) => {
      await signIn(page, who);
      const text = await inboxText(page);
      check(`${who.name} (${why}): no notice of Cara's reply in the Inbox`, !text.includes('replied in a thread') && !text.includes('Monday works for me'), text.slice(0, 400));
      await shot(page, `${who.name.split(' ')[0].toLowerCase()}-inbox-nothing`);
    });
  }
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 767,
    replyId,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Thread-reply evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
