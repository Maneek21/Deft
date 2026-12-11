// Browser evidence for #769 and #776: each person sets how a channel notifies
// them (All messages, Mentions only, Mute), and @here, @all and @channel reach
// "Mentions only". On a desktop the level is an icon pill in the channel
// header (a bell, an @, a crossed bell); on a phone it is in the More menu.
// In #ops, Mia switches to "Mentions only": a normal post gives her nothing; a
// native @mention of her (the live composer's [[deft:person:<id>]] form, with
// native mentions on) reaches her; @here reaches her because she is online;
// @all and @channel reach everyone in #ops; @all written as code reaches no one
// as a mention. Then she mutes #ops and even @all gives her nothing. Nora is on
// "Mentions only" and offline, so @here passes her by; Max stays on All
// messages. Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-chat-broadcast-evidence.ts).
//
// One continuous captioned video (desktop, light) plus unrecorded shots: the
// More menu at phone width and Nora's and Max's Inboxes. Every screenshot is
// taken only after what it shows has been checked; the database is checked
// too. summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_CHAT_BROADCAST_FIXTURE_PATH;
const output = process.env.DEFT_CHAT_BROADCAST_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owen, mia, max, nora } = fixture.people;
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
// The desktop picker: an icon pill with the real select laid invisibly over it, named by its level.
const pickerName = /^Channel alerts: /;
const LEVEL_LABELS = { all: 'All messages', mentions: 'Mentions only', nothing: 'Mute' };
const LEVEL_ICONS = { all: 'bell', mentions: 'at-sign', nothing: 'bell-off' };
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

/** One Inbox tab, as text. */
async function inboxTab(page, tab) {
  if (!new URL(page.url()).pathname.startsWith('/inbox')) {
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  }
  const button = page.getByRole('tab', { name: tab });
  await button.waitFor();
  await button.click();
  await page.waitForTimeout(1500);
  return pageText(page);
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
/** Owen's post gives exactly these notices. */
async function expectNotices(name, messageId, expected) {
  const notices = await noticesFor(messageId);
  check(name, JSON.stringify(notices) === JSON.stringify(expected), JSON.stringify(notices));
}
/** The same, for a notice a background job delivers (a native mention): waits up to 30 s for it. */
async function expectNoticesSoon(name, messageId, expected) {
  let notices = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    notices = await noticesFor(messageId);
    if (JSON.stringify(notices) === JSON.stringify(expected)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(name, JSON.stringify(notices) === JSON.stringify(expected), JSON.stringify(notices));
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
  await checkPill(page, level);
}

/** The desktop pill: the size of the old mute toggle, its icon and its name the level. */
async function checkPill(page, level) {
  const picker = page.getByRole('combobox', { name: pickerName });
  const pill = page.locator('[data-chat-header] label', { has: picker });
  const box = await pill.boundingBox();
  check(`Desktop: the pill is an icon pill, about 36 x 30 px (${level})`,
    Boolean(box && Math.abs(box.width - 36) <= 2 && Math.abs(box.height - 30) <= 2), JSON.stringify(box));
  check(`Desktop: the pill's icon is ${LEVEL_ICONS[level]}`, await pill.locator('svg').getAttribute('data-icon') === LEVEL_ICONS[level]);
  check(`Desktop: the pill is named "Channel alerts: ${LEVEL_LABELS[level]}"`,
    await picker.getAttribute('aria-label') === `Channel alerts: ${LEVEL_LABELS[level]}` && await pill.getAttribute('title') === `Channel alerts: ${LEVEL_LABELS[level]}`);
  check(`Desktop: the select itself is invisible over the pill`, await picker.evaluate((el) => getComputedStyle(el).opacity) === '0');
}

// What Owen posts. The editor sends rich text; an agent or API client may send markdown.
const POSTS = {
  normal: '<p>Lunch is in the kitchen.</p>',
  native: `[[deft:person:${mia.id}]] can you check the gate?`,
  here: '<p>@here standup in 5</p>',
  all: '<p>@all fire drill at 3</p>',
  channel: '@channel the van is back',
  code: '<p><code>@all</code> is how you reach everyone</p>',
  link: '<p>the drill notes are at https://notes.example.test/@all/drill</p>',
  muted: '<p>@all the gate code changed</p>',
};

const chatHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded,
  // as Owen (the sender), so Mia, Max and Nora are all still offline.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, owen);
    for (const url of [chatHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });
  check('The fixture: Nora starts on "Mentions only", Mia on "All messages"',
    (await levelOf(nora)).notification_level === 'mentions' && (await levelOf(mia)).notification_level === 'all');

  await journey('chat-broadcast', {}, async (page) => {
    await caption(page, `${mia.name} sets #${fixture.spaceName} to "Mentions only". @here, @all and @channel now count as mentions there.`);
    await signIn(page, mia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const picker = page.getByRole('combobox', { name: pickerName });
    await picker.waitFor();
    const options = await picker.locator('option').allTextContents();
    check('The choices are All messages, Mentions only, Mute', JSON.stringify(options) === JSON.stringify(['All messages', 'Mentions only', 'Mute']), JSON.stringify(options));
    await checkPill(page, 'all');
    check('Desktop: no old mute toggle', await page.locator('button[title="Mute channel"], button[title="Unmute channel"]').count() === 0);
    await choose(page, 'mentions', 'Mentions only');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await picker.waitFor();
    check('After a reload the picker still shows "Mentions only"', await picker.inputValue() === 'mentions');
    await checkPill(page, 'mentions');
    await shot(page, 'picker-mentions-only');

    await caption(page, `${owen.name} posts a normal message: it does not tell ${mia.name}. Then he @mentions her: that reaches her.`);
    await expectNotices('A normal post: only Max (All messages) is told', await owenPosts(POSTS.normal), ['Max:message']);
    const nativeId = await owenPosts(POSTS.native);
    await expectNoticesSoon('A native @mention of Mia: she gets a mention on Mentions only; Max the usual notice; Nora nothing',
      nativeId, ['Max:message', 'Mia:mention']);
    const nativeAttention = await query(`SELECT count(*)::int AS n FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_type='native_mention' AND link LIKE '%message=' || $3 || '%'`, [fixture.orgId, mia.id, nativeId]);
    check('The native @mention waits for Mia in "Needs you" (one attention item)', nativeAttention[0]?.n === 1, JSON.stringify(nativeAttention));
    await page.getByText('can you check the gate').first().waitFor();
    check(`${mia.name}'s #${fixture.spaceName} shows the @mention as a person chip, not a raw token`,
      !(await pageText(page)).includes('[[deft:person:'));
    await shot(page, 'native-mention');

    await caption(page, `@here: ${mia.name} is online, so it reaches her. ${nora.name} (Mentions only, offline) is not told.`);
    await expectNotices('@here: Mia (online) gets a mention; Nora (offline) nothing; Max (offline, All messages) the usual notice',
      await owenPosts(POSTS.here), ['Max:message', 'Mia:mention']);

    await caption(page, `@all and @channel reach everyone in #${fixture.spaceName} as a mention. @all written as code, or inside a web address, does not.`);
    await expectNotices('@all: a mention for Mia, Max and Nora', await owenPosts(POSTS.all), ['Max:mention', 'Mia:mention', 'Nora:mention']);
    await expectNotices('@channel (sent as markdown): a mention for Mia, Max and Nora', await owenPosts(POSTS.channel), ['Max:mention', 'Mia:mention', 'Nora:mention']);
    await expectNotices('@all as code: only Max (All messages) is told, as for a normal post', await owenPosts(POSTS.code), ['Max:message']);
    await expectNotices('@all inside a web address: only Max (All messages) is told, as for a normal post', await owenPosts(POSTS.link), ['Max:message']);
    const shown = (text) => page.getByText(text).first();
    await shown('drill notes are at').waitFor();
    check(`${mia.name}'s #${fixture.spaceName} shows the posts that followed`,
      await shown('standup in 5').isVisible() && await shown('fire drill at 3').isVisible() && await shown('the van is back').isVisible());
    await shot(page, 'chat-broadcasts');

    await caption(page, `${mia.name}'s Inbox: @here, @all and @channel wait on "Needs you"; the normal post, the code and the web address do not.`);
    const needsYou = await inboxTab(page, /Needs you/);
    check(`Mia's "Needs you": the @here, @all and @channel posts, and not the normal post, the code or the web address`,
      needsYou.includes('standup in 5') && needsYou.includes('fire drill at 3') && needsYou.includes('the van is back')
        && !needsYou.includes('Lunch is in the kitchen') && !needsYou.includes('is how you reach everyone')
        && !needsYou.includes('drill notes are at'), needsYou.slice(0, 600));
    await shot(page, 'mia-inbox-needs-you');

    await caption(page, `${mia.name} mutes #${fixture.spaceName}: now even @all gives her nothing`);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await picker.waitFor();
    await choose(page, 'nothing', 'Mute');
    await expectNotices('Muted: @all gives Mia nothing (Max and Nora still get a mention)', await owenPosts(POSTS.muted), ['Max:mention', 'Nora:mention']);
    await shot(page, 'picker-mute');
  });

  // The channel at phone width (unrecorded): the level is in the More menu, after the views and Members.
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, mia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const more = page.getByRole('button', { name: 'More channel actions' });
    await more.waitFor();
    check('Phone: no level picker on the header bar', !(await page.getByRole('combobox', { name: pickerName }).isVisible()));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await more.click();
    const sheet = page.getByRole('dialog', { name: 'Channel actions' });
    await sheet.waitFor();
    const radios = await sheet.getByRole('menuitemradio').evaluateAll((els) => els.map((el) => `${el.textContent?.trim()}:${el.getAttribute('aria-checked')}`));
    check('Phone: More lists Chat, Docs, then the three levels, Mute checked',
      JSON.stringify(radios) === JSON.stringify(['Chat:true', 'Docs:false', 'All messages:false', 'Mentions only:false', 'Mute:true']), JSON.stringify(radios));
    const box = await sheet.boundingBox();
    check('Phone: the open menu fits the screen', Boolean(box && box.x >= -0.5 && box.x + box.width <= PHONE.width + 0.5), JSON.stringify(box));
    await shot(page, 'phone-more-levels');
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'PATCH' && new URL(candidate.url()).pathname === `/api/spaces/${fixture.spaceId}/notification-level`),
      sheet.getByRole('menuitemradio', { name: 'Mentions only', exact: true }).click(),
    ]);
    check('Phone: Mia picks "Mentions only" in More (saved, 200)', response.status() === 200, response.status());
    const row = await levelOf(mia);
    check('Phone: the database keeps it', row.notification_level === 'mentions' && row.is_muted === false, JSON.stringify(row));
    await more.click();
    await sheet.waitFor();
    check('Phone: More now shows "Mentions only" checked',
      await sheet.getByRole('menuitemradio', { name: 'Mentions only', exact: true }).getAttribute('aria-checked') === 'true');
    await shot(page, 'phone-more-mentions-only');
  });

  // Nora, on Mentions only and offline for @here (unrecorded).
  await journey('inbox-nora', { video: false }, async (page) => {
    await signIn(page, nora);
    const needsYou = await inboxTab(page, /Needs you/);
    check(`Nora's "Needs you": both @all posts and the @channel, not the @here (she was offline)`,
      needsYou.includes('fire drill at 3') && needsYou.includes('the van is back') && needsYou.includes('the gate code changed')
        && !needsYou.includes('standup in 5'), needsYou.slice(0, 600));
    await shot(page, 'nora-inbox-needs-you');
    const updates = await inboxTab(page, /Updates/);
    check(`Nora's "Updates" is empty: on Mentions only, the normal post and the code tell her nothing`,
      !updates.includes('Lunch is in the kitchen') && !updates.includes('is how you reach everyone'), updates.slice(0, 600));
  });

  // Max, on All messages: told of every post (unrecorded).
  await journey('inbox-max', { video: false }, async (page) => {
    await signIn(page, max);
    const needsYou = await inboxTab(page, /Needs you/);
    check(`Max's "Needs you": the @all and @channel posts`, needsYou.includes('fire drill at 3') && needsYou.includes('the van is back'), needsYou.slice(0, 600));
    await shot(page, 'max-inbox-needs-you');
    const updates = await inboxTab(page, /Updates/);
    check(`Max's "Updates": the normal post, the @here (he was offline) and the code`,
      updates.includes('Lunch is in the kitchen') && updates.includes('standup in 5') && updates.includes('is how you reach everyone'), updates.slice(0, 600));
    await shot(page, 'max-inbox-updates');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: '769+776',
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Chat-broadcast evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
