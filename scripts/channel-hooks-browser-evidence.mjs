// Browser evidence for #847: incoming webhooks for channels (server part).
// In Larkspur Freight, Nadia Brook (owner) has #deploys open. Through the
// real API she makes a webhook for #deploys; a curl-style post to its URL
// appears in the channel; she revokes it; the next post to the same URL is
// refused with the one not-found answer. The admin panel for webhooks is a
// follow-up PR, so the webhook is made and revoked through the API, with
// Nadia's own session, from her open page. Runs on GitHub Actions only,
// against a made-up workspace
// (apps/api/test/fixtures/seed-channel-hooks-evidence.ts).
//
// One captioned video (desktop, light) plus shots: the post in the channel,
// the channel after the revoke and the refused post, the post at phone width
// 390 px and in dark theme. Every screenshot is taken only after what it
// shows has been checked; the database is checked too (only a hash of the
// token is stored, the revoke is recorded, the post queued no job,
// notification or agent action). summary.json lists each check and each API
// result (no token values); the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_CHANNEL_HOOKS_FIXTURE_PATH;
const output = process.env.DEFT_CHANNEL_HOOKS_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { nadia, omar, gwen, deploys } = fixture;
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
const HOOK_NAME = 'Deploy notices';
const FIRST_TEXT = 'Deploy *4.2* finished on the staging cluster: <https://ci.example.test/run/7|run 7>';
const SECOND_TEXT = 'Deploy 4.3 finished on the staging cluster';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const apiResults = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const record = (call, status, body) => {
  const entry = { call, status, code: body?.code ?? null, ok: body?.ok ?? null };
  apiResults.push(entry);
  console.log('API', JSON.stringify(entry));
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

/** An API call with the signed-in person's own session, made from their page. */
const sessionCall = (page, method, apiPath, body) => page.evaluate(async ({ apiBase, method, apiPath, body }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(`${apiBase}${apiPath}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, cacheControl: response.headers.get('cache-control'), body: json };
}, { apiBase, method, apiPath, body });

/** A post the way an outside tool sends one: no session, JSON body, the webhook URL only. */
async function curlPost(url, text, label) {
  const response = await fetch(`${apiBase}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  // A stored post is answered with the plain text `ok`; a refusal with JSON.
  const answer = await response.text();
  let body = null;
  try { body = JSON.parse(answer); } catch { /* the plain-text answer */ }
  record(label, response.status, body ?? { ok: answer === 'ok' ? true : null });
  return { status: response.status, body, text: answer };
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP, theme = 'light' } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', colorScheme: theme,
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage not ready */ } }, theme);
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
      const shortBy = (VIDEO_MIN_SECONDS + 2) * 1000 - (Date.now() - startedAt);
      if (shortBy > 0) await page.waitForTimeout(shortBy);
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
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

// ---------- Database ----------
async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
const hookRow = async (id) => (await query('SELECT id, token_hash, token_last4, sender_user_id, created_by, revoked_at, revoked_by FROM channel_hooks WHERE id = $1', [id]))[0];
const hookPosts = async (senderId) => query('SELECT id, content, metadata FROM messages WHERE space_id = $1 AND user_id = $2 ORDER BY created_at', [deploys.id, senderId]);
/** Rows in any of these tables that mention the message id anywhere. Tables that don't exist are skipped. */
async function rowsMentioning(messageId) {
  const found = {};
  for (const table of ['job_queue', 'notifications', 'agent_actions', 'attention_items', 'chat_observations']) {
    const exists = (await query('SELECT to_regclass($1) AS t', [`public.${table}`]))[0].t;
    if (!exists) continue;
    const rows = await query(`SELECT count(*)::int AS n FROM ${table} x WHERE to_jsonb(x)::text LIKE '%' || $1 || '%'`, [messageId]);
    found[table] = rows[0].n;
  }
  return found;
}

const chatHref = `${base}/chat?space=${encodeURIComponent(deploys.id)}`;
const hooksPath = `/api/spaces/${encodeURIComponent(deploys.id)}/hooks`;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function openDeploys(page) {
  await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
  // The channel title, wherever it shows: at phone width the sidebar is closed.
  await page.locator(':text("deploys"):visible').first().waitFor();
  await page.waitForTimeout(1500);
}
const postBubble = (page) => page.getByRole('link', { name: 'run 7' }).first();

let failed = null;
let hook = null;
let firstPostId = null;
try {
  // The dev server compiles each page on its first visit; visit once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, nadia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);
  });

  // Who may make a webhook: a member and a guest are refused (unrecorded).
  for (const [who, label] of [[omar, 'member'], [gwen, 'guest']]) {
    await journey(`refused-${label}`, { video: false }, async (page) => {
      await signIn(page, who);
      const made = await sessionCall(page, 'POST', hooksPath, { name: `${label} hook` });
      record(`create webhook as a ${label}`, made.status, made.body);
      check(`A ${label} can't make a webhook (403, no URL)`, made.status === 403 && !made.body?.url, `HTTP ${made.status} ${made.body?.code ?? ''}`);
    });
  }
  const before = await query('SELECT count(*)::int AS n FROM channel_hooks WHERE space_id = $1', [deploys.id]);
  check('No webhook exists after the refused attempts', before[0].n === 0, before[0].n);

  // The recorded journey.
  await journey('webhook-post-and-revoke', {}, async (page) => {
    await signIn(page, nadia);
    await openDeploys(page);
    await caption(page, 'Nadia (owner) has #deploys open. She makes an incoming webhook for it through the API (the admin panel is a follow-up).');

    const made = await sessionCall(page, 'POST', hooksPath, { name: HOOK_NAME });
    record('create webhook as the owner', made.status, made.body);
    check('The owner makes a webhook (201)', made.status === 201, `HTTP ${made.status}`);
    check('The URL comes back once, not cached (Cache-Control no-store)', /no-store/.test(made.cacheControl ?? ''), made.cacheControl);
    hook = { id: made.body.hook.id, url: made.body.url, token: made.body.token };
    check('The token has the dhk_ prefix and the URL ends with it', hook.token.startsWith('dhk_') && hook.url === `/api/hooks/${hook.id}/${hook.token}`);
    const row = await hookRow(hook.id);
    check('Only a sha256 of the token is stored, plus its last 4 characters',
      row.token_hash === sha256(hook.token) && row.token_hash !== hook.token && row.token_last4 === hook.token.slice(-4) && !JSON.stringify(row).includes(hook.token));
    const listed = await sessionCall(page, 'GET', hooksPath);
    record('list webhooks as the owner', listed.status, listed.body);
    check('The list shows the webhook without its token or hash',
      listed.status === 200 && listed.body.hooks.some((entry) => entry.id === hook.id) && !JSON.stringify(listed.body).includes(hook.token) && !JSON.stringify(listed.body).includes(row.token_hash));

    await caption(page, 'An outside tool posts to the webhook URL, the way curl would: no session, just JSON.');
    const posted = await curlPost(hook.url, FIRST_TEXT, 'post to the webhook');
    check('The post is accepted (200 ok)', posted.status === 200 && posted.text === 'ok', `HTTP ${posted.status} ${posted.text}`);
    await postBubble(page).waitFor();
    const text = await pageText(page);
    check('The post shows in #deploys with the webhook\'s name', text.includes(HOOK_NAME) && text.includes('finished on the staging cluster'));
    check('Its link reads "run 7" and goes to the address that was sent', (await postBubble(page).getAttribute('href')) === 'https://ci.example.test/run/7');
    const posts = await hookPosts(row.sender_user_id);
    check('One message in #deploys from the webhook\'s own sender, marked as a webhook post',
      posts.length === 1 && posts[0].metadata?.channel_hook?.hook_id === hook.id, JSON.stringify(posts.map((post) => post.metadata)));
    firstPostId = posts[0].id;
    await shot(page, 'post-in-channel');

    await caption(page, 'Nadia revokes the webhook through the API.');
    const revoked = await sessionCall(page, 'DELETE', `${hooksPath}/${encodeURIComponent(hook.id)}`);
    record('revoke webhook as the owner', revoked.status, revoked.body);
    check('The revoke works (200 ok)', revoked.status === 200 && revoked.body?.ok === true, `HTTP ${revoked.status}`);
    const after = await hookRow(hook.id);
    check('The database records the revoke and who did it', after.revoked_at !== null && after.revoked_by === nadia.id);

    await caption(page, 'The same URL right after the revoke: the post is refused with the one not-found answer.');
    const refused = await curlPost(hook.url, SECOND_TEXT, 'post to the revoked webhook');
    check('The next post is refused (404 HOOK_NOT_FOUND)', refused.status === 404 && refused.body?.code === 'HOOK_NOT_FOUND', `HTTP ${refused.status} ${refused.body?.code}`);
    const madeUp = await curlPost(`/api/hooks/${hook.id}/dhk_${'0'.repeat(43)}`, SECOND_TEXT, 'post with a wrong token');
    check('A wrong token gets the same answer (404 HOOK_NOT_FOUND)', madeUp.status === 404 && madeUp.body?.code === 'HOOK_NOT_FOUND', `HTTP ${madeUp.status} ${madeUp.body?.code}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await postBubble(page).waitFor();
    const reloaded = await pageText(page);
    check('After a reload the first post is still there and the refused one never appeared',
      reloaded.includes('finished on the staging cluster') && !reloaded.includes('Deploy 4.3 finished'));
    check('Still exactly one webhook message in the database', (await hookPosts(after.sender_user_id)).length === 1);
    await shot(page, 'after-revoke-next-post-refused');
  });

  // The post queued nothing.
  const mentions = await rowsMentioning(firstPostId);
  check('The webhook post queued no job, notification, agent action or attention item',
    Object.values(mentions).every((n) => n === 0), JSON.stringify(mentions));

  // The same post at phone width and in dark theme, seen by the member (unrecorded).
  await journey('phone-390', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, omar);
    await openDeploys(page);
    await postBubble(page).waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('At 390 px the member sees the webhook post and nothing scrolls sideways', overflow <= 0, `${overflow}px`);
    await shot(page, 'post-phone-390');
  });
  await journey('dark', { video: false, theme: 'dark' }, async (page) => {
    await signIn(page, omar);
    await openDeploys(page);
    await postBubble(page).waitFor();
    check('Dark theme is on', await page.evaluate(() => document.documentElement.classList.contains('dark')));
    await shot(page, 'post-dark');
  });

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 847,
    note: 'The webhook is made and revoked through the API with the owner\'s own session; the admin panel for webhooks is a follow-up PR.',
    total: checks.length,
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    screenshots, videos, errors, apiResults, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Channel webhook evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
