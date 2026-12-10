// Browser evidence for #772: an in-app link that opens a thread opens it even
// when the link's space is not the one last open. Mia opens #ops and its
// thread. Owen replies in a #design thread Mia replied in earlier, so her
// Inbox gets a "replied in a thread" item. She opens the Inbox inside the app
// and clicks it: #design opens WITH its thread (before the fix: #design with
// no thread). She closes the thread; it stays closed. Back in #ops with its
// thread open, she clicks a link to a thread that does not exist: the old
// thread closes and stays closed. Runs on GitHub Actions only, against a
// made-up workspace (apps/api/test/fixtures/seed-thread-deeplink-evidence.ts).
//
// One continuous captioned video (desktop, light) plus one unrecorded shot:
// the Inbox item's result at phone width. Every screenshot is taken only after
// what it shows has been checked; the database is checked too. summary.json
// lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_THREAD_DEEPLINK_FIXTURE_PATH;
const output = process.env.DEFT_THREAD_DEEPLINK_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owen, mia } = fixture.people;
const { ops, design, text, missingThreadId } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const STAYS_CLOSED_MS = 3000;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const threadTitle = `${owen.name} replied in a thread in #${design.name}`;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
// Outside #772: the Inbox marks the item it opens through /api/attention/<id>/<action>.
// When that answers 404 (the item already went away), master's use-attention hook
// rejects with the server's message and nothing catches it. That rejection is
// recorded here as an observation, only when such a 404 was seen; every other page
// error still fails the run.
const observations = [];
const attention404s = [];
const videos = [];
let owenReplyId = null;
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};

// ---------- Captions and screenshots ----------
const captionText = new WeakMap();
const applyCaption = (page, value) => page.evaluate((caption) => {
  sessionStorage.setItem('evidence-caption', caption);
  window.__paintEvidenceCaption?.();
}, value).catch(() => undefined);
const caption = async (page, value) => {
  captionText.set(page, value);
  await applyCaption(page, value);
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

// ---------- The thread panel ----------
// The panel has no label of its own: it is the element whose header holds the
// "Thread" heading (thread-panel.tsx: panel > header > title group > h3).
/** The open thread panel's text, or null when no panel is open. */
const threadPanel = (page) => page.evaluate(() => {
  const headings = [...document.querySelectorAll('h3')].filter((node) => node.textContent?.trim() === 'Thread');
  if (headings.length === 0) return null;
  const panel = headings[0].parentElement?.parentElement?.parentElement;
  return { count: headings.length, text: (panel?.innerText ?? '').replace(/\s+/g, ' ') };
});
const waitForPanelWith = (page, value) => page.waitForFunction((wanted) => {
  const heading = [...document.querySelectorAll('h3')].find((node) => node.textContent?.trim() === 'Thread');
  return Boolean(heading?.parentElement?.parentElement?.parentElement?.innerText.includes(wanted));
}, value, { timeout: 30_000 });
const waitForNoPanel = (page) => page.waitForFunction(
  () => ![...document.querySelectorAll('h3')].some((node) => node.textContent?.trim() === 'Thread'), undefined, { timeout: 30_000 });
/** The desktop close (X) button: the header's own button, next to the title group. */
const closeButton = (page) => page.locator('h3').filter({ hasText: /^Thread$/ }).first().locator('xpath=../../button');
const threadIndicator = (page) => page.getByRole('button', { name: /1 thread reply/ }).first();
const channelName = (page) => page.locator('[data-chat-header] h2').first().innerText();
const params = (page) => new URL(page.url()).searchParams;
/** A marker that only survives moves inside the app (a full page load clears it). */
const markPage = (page) => page.evaluate(() => { window.__evidenceSamePage = true; });
const samePage = (page) => page.evaluate(() => window.__evidenceSamePage === true);

// ---------- The database and the API ----------
async function query(sqlText, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(sqlText, values)).rows; } finally { await client.end(); }
}
/** Retries a read until it returns rows (the Inbox copy is written by a queued job). */
async function rowsWithin(seconds, read) {
  for (let attempt = 0; attempt < seconds; attempt += 1) {
    const rows = await read();
    if (rows.length > 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return read();
}

/** Owen replies in the #design thread through the API, as the app does. */
async function owenReplies() {
  const login = await fetch(`${apiBase}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: owen.email, password: fixture.password }) });
  const data = await login.json();
  const token = data.accessToken ?? data.access_token;
  if (!login.ok || !token) throw new Error(`Owen's sign-in failed with ${login.status}`);
  const response = await fetch(`${apiBase}/api/messages/${design.id}`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ content: `<p>${text.owenReply}</p>`, parent_id: design.parentId }) });
  const posted = await response.json().catch(() => ({}));
  check(`${owen.name}'s reply is saved in the #${design.name} thread (201)`, response.status === 201 && posted.parent_id === design.parentId,
    `${response.status} ${JSON.stringify(posted).slice(0, 300)}`);
  return posted.id;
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
      let value = '';
      try { value = sessionStorage.getItem('evidence-caption') ?? ''; } catch { /* storage not ready */ }
      let bar = document.getElementById('evidence-caption');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'evidence-caption';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
          + 'background:rgba(15,23,42,.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(bar);
      }
      if (bar.textContent !== value) bar.textContent = value;
      bar.style.display = value && !window.__evidenceCaptionHidden ? 'block' : 'none';
    };
    setInterval(window.__paintEvidenceCaption, 500);
  });
  const page = await context.newPage();
  page.on('domcontentloaded', () => {
    const value = captionText.get(page);
    if (value !== undefined) void applyCaption(page, value);
  });
  page.on('pageerror', (error) => {
    if (error.message === 'Not found' && attention404s.some((entry) => entry.page === name && !entry.used)) {
      const entry = attention404s.find((candidate) => candidate.page === name && !candidate.used);
      entry.used = true;
      observations.push(`${name}: the Inbox's own ${entry.action} request answered 404 and use-attention.ts left the rejection uncaught (not #772's code)`);
      return;
    }
    errors.push(`${name}: ${error.message}`);
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    const attention = url.pathname.match(/^\/api\/attention\/[^/]+\/(seen|acknowledge|resolve|snooze)$/);
    if (attention && response.status() === 404 && response.request().method() === 'POST') attention404s.push({ page: name, action: attention[1], used: false });
    if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${url.pathname}`);
  });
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

/** Opens the Inbox tab that holds the item and clicks the item (a link inside the app). */
async function openInboxItem(page, lane) {
  const tab = page.getByRole('tab', { name: lane === 'needs_you' ? /Needs you/ : /Updates/ });
  await tab.waitFor();
  await tab.click();
  const row = page.getByText(threadTitle).first();
  await row.waitFor();
  return row;
}

/** What step b claims: #design with its own thread open at Owen's reply, nothing of #ops. */
async function checkDesignThreadOpen(page, label) {
  await page.waitForURL((url) => url.pathname === '/chat' && url.searchParams.get('space') === design.id);
  await waitForPanelWith(page, text.owenReply);
  const panel = await threadPanel(page);
  check(`${label}: the address is #${design.name} with thread=<the #${design.name} parent>`,
    params(page).get('space') === design.id && params(page).get('thread') === design.parentId, page.url());
  check(`${label}: the channel shown is #${design.name}`, await channelName(page) === design.name, await channelName(page));
  check(`${label}: one thread panel, the #${design.name} thread, with ${owen.name}'s reply`, panel?.count === 1
    && panel.text.includes(text.designParent) && panel.text.includes(text.designReply) && panel.text.includes(text.owenReply), panel?.text);
  check(`${label}: the #${ops.name} thread is not shown`, !panel.text.includes(text.opsParent) && !panel.text.includes(text.opsReply), panel.text);
}

const opsHref = `${base}/chat?space=${encodeURIComponent(ops.id)}`;
const designThreadHref = `${base}/chat?space=${encodeURIComponent(design.id)}&thread=${encodeURIComponent(design.parentId)}`;
let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once,
  // unrecorded, as Owen, so Mia's last-open space is not touched.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, owen);
    for (const url of [opsHref, designThreadHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  let item = null;
  await journey('thread-links', {}, async (page) => {
    await caption(page, `${mia.name} is in #${ops.name} and #${design.name}. She opens #${ops.name} first, so it is the last space she had open.`);
    await signIn(page, mia);
    await page.goto(opsHref, { waitUntil: 'domcontentloaded' });
    await page.getByText(text.opsParent).first().waitFor();

    // a. The #ops thread, opened from its reply button.
    await caption(page, `${mia.name} opens the #${ops.name} thread from its reply button`);
    await threadIndicator(page).click();
    await waitForPanelWith(page, text.opsReply);
    await page.waitForURL((url) => url.searchParams.get('thread') === ops.parentId);
    const opsPanel = await threadPanel(page);
    check(`a. The panel shows the #${ops.name} thread`, opsPanel?.count === 1 && opsPanel.text.includes(text.opsParent) && opsPanel.text.includes(text.opsReply), opsPanel?.text);
    check(`a. The address names the #${ops.name} thread`, params(page).get('space') === ops.id && params(page).get('thread') === ops.parentId, page.url());
    await shot(page, 'ops-thread-open');

    // Owen replies in the #design thread; Mia replied there earlier, so her Inbox gets an item.
    await caption(page, `${owen.name} replies in a #${design.name} thread ${mia.name} replied in earlier. Her Inbox gets a "replied in a thread" item.`);
    owenReplyId = await owenReplies();
    const expectedLink = `/chat?space=${design.id}&message=${owenReplyId}&thread=${design.parentId}`;
    const notices = await rowsWithin(20, () => query(
      `SELECT user_id, type, title, link FROM notifications WHERE org_id=$1 AND metadata->>'message_id'=$2`, [fixture.orgId, owenReplyId]));
    check(`The database: ${mia.name} gets one notice for the reply, linking to the #${design.name} thread`,
      notices.length === 1 && notices[0].user_id === mia.id && notices[0].title === threadTitle && notices[0].link === expectedLink, JSON.stringify(notices));
    const items = await rowsWithin(30, () => query(
      `SELECT lane, title, link, state FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key=$3`,
      [fixture.orgId, mia.id, `thread:${design.parentId}`]));
    item = items[0];
    check(`The database: ${mia.name}'s Inbox holds the item "${threadTitle}" with that link`,
      items.length === 1 && item.title === threadTitle && item.link === expectedLink, JSON.stringify(items));

    // b. The original bug: the Inbox item opens #design WITH its thread.
    await caption(page, `${mia.name} opens her Inbox in the app and clicks the item. Before the fix, #${design.name} opened with no thread.`);
    await markPage(page);
    await page.locator('a[href="/inbox"]').filter({ hasText: 'Notifications' }).filter({ visible: true }).first().click();
    await page.waitForURL((url) => url.pathname === '/inbox');
    const row = await openInboxItem(page, item.lane);
    check(`b. ${mia.name}'s Inbox shows "${threadTitle}"`, await row.isVisible());
    await row.click();
    await checkDesignThreadOpen(page, 'b');
    check('b. The Inbox and the item were opened inside the app (no page load)', await samePage(page));
    await shot(page, 'inbox-item-opens-design-thread');

    // c. A closed thread stays closed.
    await caption(page, `${mia.name} closes the thread. It stays closed.`);
    await closeButton(page).click();
    await waitForNoPanel(page);
    await page.waitForTimeout(STAYS_CLOSED_MS);
    check(`c. ${STAYS_CLOSED_MS / 1000} seconds after closing, no thread panel is open`, await threadPanel(page) === null);
    check(`c. The address is #${design.name} with no thread`, params(page).get('space') === design.id && !params(page).get('thread'), page.url());
    await shot(page, 'thread-closed-stays-closed');

    // d. A link to a thread that cannot open closes the thread open before it.
    await caption(page, `Back in #${ops.name}, ${mia.name} opens the #${ops.name} thread again`);
    await page.goto(opsHref, { waitUntil: 'domcontentloaded' });
    await page.getByText(text.opsParent).first().waitFor();
    await threadIndicator(page).click();
    await waitForPanelWith(page, text.opsReply);
    await page.waitForURL((url) => url.searchParams.get('thread') === ops.parentId);
    check(`d. The #${ops.name} thread is open again`, (await threadPanel(page))?.text.includes(text.opsParent));
    await caption(page, `${mia.name} clicks a link in #${ops.name} to a thread that no longer exists. The open thread closes.`);
    await markPage(page);
    const [threadRead] = await Promise.all([
      page.waitForResponse((candidate) => new URL(candidate.url()).pathname === `/api/messages/${missingThreadId}/thread`),
      page.getByRole('link', { name: text.opsLinkLabel }).click(),
    ]);
    check('d. The link moves inside the app (no page load) to that thread',
      await samePage(page) && params(page).get('space') === ops.id && params(page).get('thread') === missingThreadId, page.url());
    check('d. The server says that thread does not exist (404)', threadRead.status() === 404, threadRead.status());
    await waitForNoPanel(page);
    await page.waitForTimeout(STAYS_CLOSED_MS);
    check(`d. ${STAYS_CLOSED_MS / 1000} seconds later, the old #${ops.name} thread is still closed`, await threadPanel(page) === null);
    check(`d. The channel shown is still #${ops.name}`, await channelName(page) === ops.name
      && await page.getByRole('link', { name: text.opsLinkLabel }).isVisible(), await channelName(page));
    await shot(page, 'missing-thread-link-closes-old-thread');
  });

  // Step b's result at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, mia);
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const row = await openInboxItem(page, item.lane);
    await row.click();
    await checkDesignThreadOpen(page, 'Phone');
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-inbox-item-opens-design-thread');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 772,
    owenReplyId,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, observations, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Thread-link evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
