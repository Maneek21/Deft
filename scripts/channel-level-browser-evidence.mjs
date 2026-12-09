// Browser evidence for #769: each person chooses how a channel notifies them,
// All messages / Direct mentions only / Mute. In #ops, Mia switches to
// "Direct mentions only": a normal post and an @all (plain text, as on master)
// give her nothing, a direct mention reaches her; then she mutes #ops and even
// a direct mention gives nothing. Max stays on All messages. Runs on GitHub
// Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-channel-level-evidence.ts).
//
// One continuous captioned video (desktop, light) plus unrecorded shots: the
// picker at phone width and Max's Inbox. Every screenshot is taken only after
// what it shows has been checked; the database is checked too. summary.json
// lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_CHANNEL_LEVEL_FIXTURE_PATH;
const output = process.env.DEFT_CHANNEL_LEVEL_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owen, mia, max } = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const pickerName = `Notifications for #${fixture.spaceName}`;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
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


async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
const levelOf = async (who) => (await query('SELECT notification_level, is_muted FROM space_members WHERE space_id=$1 AND user_id=$2', [fixture.spaceId, who.id]))[0];
/** Every notice about one message, as "name:type". */
async function noticesFor(messageId) {
  const rows = await query(`SELECT user_id, type FROM notifications WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE '%message=' || $2 || '%')`, [fixture.orgId, messageId]);
  const names = new Map(Object.values(fixture.people).map((p) => [p.id, p.name.split(' ')[0]]));
  return rows.map((row) => `${names.get(row.user_id)}:${row.type}`).sort();
}

/** Owen posts through the API, as the app does. */
let owenToken = null;
async function owenPosts(content) {
  if (!owenToken) {
    const login = await fetch(`${apiBase}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: owen.email, password: fixture.password }) });
    const data = await login.json();
    owenToken = data.accessToken ?? data.access_token;
    if (!login.ok || !owenToken) throw new Error(`Owen's sign-in failed with ${login.status}`);
  }
  const response = await fetch(`${apiBase}/api/messages/${fixture.spaceId}`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${owenToken}` }, body: JSON.stringify({ content }) });
  const posted = await response.json();
  if (response.status !== 201) throw new Error(`Owen's post failed with ${response.status}`);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return posted.id;
}

async function choose(page, level, label) {
  const picker = page.getByRole('combobox', { name: pickerName });
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'PATCH' && new URL(candidate.url()).pathname === `/api/spaces/${fixture.spaceId}/notification-level`),
    picker.selectOption(level),
  ]);
  check(`Mia chooses "${label}" (saved, 200)`, response.status() === 200, response.status());
  const row = await levelOf(mia);
  check(`The database keeps Mia's choice: ${level}`, row.notification_level === level && row.is_muted === (level === 'nothing'), JSON.stringify(row));
}

const chatHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, max);
    for (const url of [chatHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('channel-notification-level', {}, async (page) => {
    await caption(page, `${mia.name} is in #${fixture.spaceName}. The bell in the channel header now sets how #${fixture.spaceName} notifies her.`);
    await signIn(page, mia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const picker = page.getByRole('combobox', { name: pickerName });
    await picker.waitFor();
    check('The picker starts on "All messages"', await picker.inputValue() === 'all');
    const options = await picker.locator('option').allTextContents();
    check('The choices are All messages, Direct mentions only, Mute', JSON.stringify(options) === JSON.stringify(['All messages', 'Direct mentions only', 'Mute']), JSON.stringify(options));

    await caption(page, `${mia.name} chooses "Direct mentions only"`);
    await choose(page, 'mentions', 'Direct mentions only');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await picker.waitFor();
    check('After a reload the picker still shows "Direct mentions only"', await picker.inputValue() === 'mentions');
    await shot(page, 'picker-direct-mentions-only');

    await caption(page, `${owen.name} posts a normal message and an @all. On "Direct mentions only" neither tells ${mia.name}; ${max.name} (All messages) hears of both.`);
    const normal = await owenPosts('<p>Lunch is in the kitchen.</p>');
    check('A normal post: Max is told, Mia is not', JSON.stringify(await noticesFor(normal)) === JSON.stringify(['Max:message']), JSON.stringify(await noticesFor(normal)));
    const everyone = await owenPosts('<p>@all fire drill at 3</p>');
    check('@all, as on master: Max is told, Mia is not', JSON.stringify(await noticesFor(everyone)) === JSON.stringify(['Max:message']), JSON.stringify(await noticesFor(everyone)));

    await caption(page, `${owen.name} mentions ${mia.name} directly. That one reaches her.`);
    const direct = await owenPosts(`<p><@${mia.id}|${mia.name}> can you check the gate?</p>`);
    check('A direct mention reaches Mia (and Max is told of the post)', JSON.stringify(await noticesFor(direct)) === JSON.stringify(['Max:message', 'Mia:mention']), JSON.stringify(await noticesFor(direct)));
    const text = await inboxText(page);
    check(`Mia's Inbox: "${owen.name} mentioned you", and nothing about the normal post or the @all`,
      text.includes(`${owen.name} mentioned you`) && !text.includes('Lunch is in the kitchen') && !text.includes('fire drill'), text.slice(0, 600));
    // The mention waits on "Needs you"; "Updates" stays empty. Check each tab, then shoot it.
    await page.getByRole('tab', { name: /Needs you/ }).click();
    await page.getByText(`${owen.name} mentioned you`).waitFor();
    check(`Mia's "Needs you" tab shows "${owen.name} mentioned you"`, await page.getByText(`${owen.name} mentioned you`).isVisible());
    await shot(page, 'mia-inbox-needs-you-direct-mention');
    await page.getByRole('tab', { name: /Updates/ }).click();
    await page.getByText("You're caught up.").waitFor();
    check(`Mia's "Updates" tab is empty: nothing about the normal post or the @all`, await page.getByText("You're caught up.").isVisible());
    await shot(page, 'mia-inbox-updates-empty');

    await caption(page, `${mia.name} mutes #${fixture.spaceName}: now even a direct mention gives nothing`);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await picker.waitFor();
    await choose(page, 'nothing', 'Mute');
    const muted = await owenPosts(`<p><@${mia.id}|${mia.name}> one more thing</p>`);
    check('Muted: a direct mention gives Mia nothing', !(await noticesFor(muted)).some((entry) => entry.startsWith('Mia:')), JSON.stringify(await noticesFor(muted)));
    await shot(page, 'picker-mute');
  });

  // The picker at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, mia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const picker = page.getByRole('combobox', { name: pickerName });
    await picker.waitFor();
    const box = await picker.boundingBox();
    check('Phone: the picker is on screen in the channel header', Boolean(box && box.x >= 0 && box.x + box.width <= PHONE.width + 1), JSON.stringify(box));
    check('Phone: the picker shows Mute', await picker.inputValue() === 'nothing');
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-picker');
  });

  // Max, on All messages: told of every post (unrecorded).
  await journey('inbox-max', { video: false }, async (page) => {
    await signIn(page, max);
    const text = await inboxText(page);
    check(`Max's Inbox (All messages) lists ${owen.name}'s posts in #${fixture.spaceName}`, text.includes(`${owen.name} in #${fixture.spaceName}`), text.slice(0, 600));
    await shot(page, 'max-inbox-all-messages');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 769,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Channel-level evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
