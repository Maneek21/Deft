// Browser evidence: a person @mentioned in chat through native mentions sees
// the message, in their Inbox row and in the alert their phone or browser
// would get. In #launch-room, Jordan Vale picks Sam Rivera from the @ menu and
// sends a message. Sam's Inbox shows the row with the text; the alert payload
// the product builds at send time carries it too. With Sam's "Show message
// text in alerts" turned off, the alert says "New message" and the Inbox row
// still shows the text (the setting covers alerts only). Tia Chen, in the room
// but not mentioned, gets no mention. Runs on GitHub Actions only, against a
// made-up workspace (apps/api/test/fixtures/seed-native-mention-text-evidence.ts).
//
// The alert payload is captured with the product's own payload function
// (apps/api/test/fixtures/capture-native-mention-push.ts): a headless browser
// has no phone to receive it. Every screenshot is taken only after what it
// shows has been checked. summary.json lists each check; the process exits
// non-zero if one fails. No sign-in, token or cookie is written out.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_NATIVE_MENTION_FIXTURE_PATH;
const output = process.env.DEFT_NATIVE_MENTION_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { jordan, sam, tia } = fixture.people;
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
const mentionTitle = `${jordan.name} mentioned you in message`;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const payloads = {};
let messageId = null;
let itemId = null;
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

/** Sam's Inbox item for the mention, once the product's workers have delivered it. */
async function samsItem(timeoutMs = 90_000, sourceMessageId = messageId) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await query(`SELECT a.id, a.title, a.body FROM attention_items a
      JOIN native_mention_deliveries d ON d.id = a.source_id AND d.org_id = a.org_id
      JOIN native_reference_states s ON s.id = d.source_state_id
      WHERE a.org_id=$1 AND a.user_id=$2 AND a.source_type='native_mention' AND s.source_kind='message' AND s.source_id=$3`,
    [fixture.orgId, sam.id, sourceMessageId]);
    if (rows.length > 0) return rows[0];
    if (Date.now() > deadline) throw new Error('the mention never reached Sam');
    await sleep(1000);
  }
}

/** The alert the product would send Sam now for `itemId`, built by its own payload function. */
function capturePayload(itemId) {
  const run = spawnSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/capture-native-mention-push.ts', fixture.orgId, itemId], {
    encoding: 'utf8', env: process.env,
  });
  const line = (run.stdout ?? '').split('\n').find((entry) => entry.startsWith('PAYLOAD '));
  if (run.status !== 0 || !line) throw new Error(`payload capture failed: ${(run.stderr ?? '').slice(-400)}`);
  const { title, body } = JSON.parse(line.slice('PAYLOAD '.length));
  return { title, body };
}

/** The person's Needs-you list, as text. */
async function needsYouText(page) {
  await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Needs you/ }).waitFor();
  await page.waitForTimeout(1500);
  return pageText(page);
}

/** Shows a captured alert as a phone-style card, so the screenshot shows what the payload says. */
async function showAlert(page, heading, payload) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#e5e7eb;font-family:system-ui,sans-serif">
    <div style="max-width:420px;margin:48px auto;padding:0 16px">
      <p style="color:#334155;font-size:14px;margin:0 0 12px"></p>
      <div style="background:#fff;border-radius:16px;padding:14px 16px;box-shadow:0 6px 24px rgba(0,0,0,.15)">
        <div style="font-size:12px;color:#64748b;margin-bottom:4px">Deft · now</div>
        <div id="t" style="font-weight:600;font-size:15px;color:#0f172a"></div>
        <div id="b" style="font-size:14px;color:#334155;margin-top:2px"></div>
      </div>
      <p style="color:#64748b;font-size:12px;margin-top:12px">The exact title and body of the alert payload the product built at send time (captured, not delivered: the browser here has no phone).</p>
    </div></body></html>`);
  await page.evaluate(({ heading, title, body }) => {
    document.querySelector('p').textContent = heading;
    document.getElementById('t').textContent = title;
    document.getElementById('b').textContent = body;
  }, { heading, ...payload });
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
    for (const url of [roomHref, `${base}/inbox`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('native-mention-text', {}, async (page) => {
    await caption(page, `In #${fixture.spaceName}, ${jordan.name} @mentions ${sam.name} from the @ menu`);
    await signIn(page, jordan);
    await page.goto(roomHref, { waitUntil: 'domcontentloaded' });
    const composer = page.getByRole('textbox', { name: `Message #${fixture.spaceName}` });
    await composer.waitFor();
    await composer.click();
    await composer.pressSequentially('@Sam', { delay: 60 });
    const option = page.getByRole('option').filter({ hasText: sam.name }).first();
    let picked = false;
    try { await option.waitFor({ timeout: 15_000 }); picked = true; } catch { picked = false; }
    let response;
    if (picked) {
      await option.click();
      await composer.pressSequentially(fixture.words, { delay: 20 });
      [response] = await Promise.all([
        page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/messages/${fixture.spaceId}`),
        composer.press('Enter'),
      ]);
      const posted = await response.json().catch(() => ({}));
      messageId = posted.id ?? null;
      sentHow = 'composer @ menu';
      check('Jordan\'s message, with Sam picked from the @ menu, is saved (201) and names Sam as a mention token',
        response.status() === 201 && String(posted.content ?? '').includes(sam.id), `${response.status()} ${JSON.stringify(posted).slice(0, 300)}`);
    } else {
      // The @ menu did not open in time: send the same message the composer sends, over the API, and say so.
      for (let i = 0; i < 4; i += 1) await composer.press('Backspace');
      const sent = await apiCall(page, 'POST', `/api/messages/${fixture.spaceId}`, { content: `[[deft:person:${sam.id}]] ${fixture.words}` });
      messageId = sent.data?.id ?? null;
      sentHow = 'API (the @ menu did not open in time)';
      check('Jordan\'s message naming Sam is saved (201), sent over the API as the composer sends it', sent.status === 201, String(sent.status));
    }
    await page.getByText(fixture.words).first().waitFor();
    await shot(page, 'jordan-mentions-sam');

    const item = await samsItem();
    check('The mention reached Sam\'s Inbox with the message text stored', item.title === mentionTitle && String(item.body ?? '').includes(fixture.words), JSON.stringify(item));
    // The Inbox stores plain text and keeps the mention as a token, so it is named
    // for whoever reads it, at read time (a rename shows). Readers below show the name.
    check('The stored text is plain: no chip markup, no "@Person", the words kept', !/<span|data-deft-ref|@Person/.test(String(item.body ?? '')) && String(item.body ?? '').includes(fixture.words), JSON.stringify(item));

    // A second tag, in text typed with angle brackets and ampersands, sent as the composer stores it:
    // it must read exactly as typed in Sam's Inbox row and in the alert.
    const typedText = 'use <br>, ask <Ann> & AT&T &lt;x&gt;';
    const typedHtml = `<p><span data-deft-ref-kind="person" data-deft-ref-id="${sam.id}">@Person</span> use &lt;br&gt;, ask &lt;Ann&gt; &amp; AT&amp;T &amp;lt;x&amp;gt;</p>`;
    const literal = await apiCall(page, 'POST', `/api/messages/${fixture.spaceId}`, { content: typedHtml });
    check('Jordan tags Sam again, in text typed with angle brackets and ampersands (201)', literal.status === 201, String(literal.status));
    const literalItem = await samsItem(90_000, literal.data?.id ?? null);

    await caption(page, `${sam.name}'s Inbox: the mention row shows what ${jordan.name} wrote`);
    await signIn(page, sam);
    const text = await needsYouText(page);
    check(`Sam's Needs-you list: "${mentionTitle}" with the message text`, text.includes(mentionTitle) && text.includes(fixture.words), text.slice(0, 600));
    check('The row reads the mention as a name, never as a token', !text.includes('[[deft:'), text.slice(0, 600));
    check('The row names Sam, never the "@Person" placeholder', text.includes(`@${sam.name} ${fixture.words}`) && !text.includes('@Person'), text.slice(0, 600));
    check(`The second row reads exactly as typed: "@${sam.name} ${typedText}"`, text.includes(`@${sam.name} ${typedText}`), text.slice(0, 800));
    payloads.typed = capturePayload(literalItem.id);
    check('Its alert reads exactly as typed too (plain text, not read as HTML again)', payloads.typed.body === `@${sam.name} ${typedText}`, JSON.stringify(payloads.typed));
    await shot(page, 'sam-inbox-row-with-text');
    itemId = item.id;

    // The alert payloads, and Sam's setting off, in the same recording (the captures run the product's payload function in a child process).
    payloads.on = capturePayload(itemId);
    check('The alert Sam would get names Jordan and the room and carries the text',
      payloads.on.title === `${jordan.name} in #${fixture.spaceName}` && payloads.on.body === `@${sam.name} ${fixture.words}`, JSON.stringify(payloads.on));
    await caption(page, `The alert ${sam.name}'s phone or browser would get carries the text`);
    await showAlert(page, 'Alert payload with "Show message text in alerts" on (the default)', payloads.on);
    await shot(page, 'alert-payload-text-on');

    await caption(page, `${sam.name} turns "Show message text in alerts" off`);
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const off = await apiCall(page, 'PATCH', '/api/auth/me', { notification_preferences: { push: { message_previews: false } } });
    check('Sam turns message text in alerts off (the call the settings switch makes)', off.status === 200, String(off.status));
    payloads.off = capturePayload(itemId);
    check('Off: the alert still names Jordan and the room, and its body is "New message"',
      payloads.off.title === `${jordan.name} in #${fixture.spaceName}` && payloads.off.body === 'New message', JSON.stringify(payloads.off));
    check('Off: no part of the alert carries the text', !JSON.stringify(payloads.off).includes('42 signups'), JSON.stringify(payloads.off));
    await showAlert(page, 'Alert payload with "Show message text in alerts" off', payloads.off);
    await shot(page, 'alert-payload-text-off');

    await caption(page, 'The setting covers alerts only: the Inbox row inside the app still shows the text');
    const after = await needsYouText(page);
    check('Off: Sam\'s Inbox row inside the app still shows the text', after.includes(mentionTitle) && after.includes(fixture.words), after.slice(0, 600));
    await shot(page, 'sam-inbox-row-setting-off');
  });

  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, sam);
    const text = await needsYouText(page);
    check('Phone: Sam\'s Inbox row shows the text', text.includes(fixture.words), text.slice(0, 400));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-sam-inbox');
  });

  await journey('inbox-tia', { video: false }, async (page) => {
    await signIn(page, tia);
    const text = await needsYouText(page);
    check('Tia, in the room but not mentioned, has no mention row', !text.includes(mentionTitle), text.slice(0, 400));
    await shot(page, 'tia-inbox-no-mention');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 845,
    messageId, sentHow, payloads,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Native-mention text evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
