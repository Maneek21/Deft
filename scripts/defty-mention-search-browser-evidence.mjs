// Browser evidence for #889: Defty is found by @-mention search in a
// brand-new workspace. The install starts empty. Ava Lindqvist (made up) sets
// up the workspace "Harbourline" through the setup page.
//   1. As Ava, GET /api/native-mentions/search?q=Defty lists Defty (raw JSON
//      kept), with capabilities {"enabled": true}.
//   2. In #general she types "@Def" and the list offers Defty (desktop and
//      phone, each recorded).
//   3. She picks Defty and sends; Defty receives the mention and answers in
//      the thread (no AI key is set, so the answer says AI is not configured).
// Then the existing-workspace case: with Defty's row taken away (a workspace
// made before the fix), search finds no Defty; the startup backfill, run
// twice, makes the row once and then nothing; and a Defty turned off stays
// off through another backfill. Runs on GitHub Actions only.
//
// Two captioned videos (desktop and phone, light) plus shots. Every
// screenshot is taken only after what it shows has been checked; the database
// is checked too. summary.json lists each check; the raw API answers are kept
// as JSON files; the process exits non-zero if a check fails.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const output = process.env.DEFT_DEFTY_SEARCH_EVIDENCE_DIR;
if (!output || !process.env.DATABASE_URL) throw new Error('Evidence and database settings are required');
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const LAPTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const VIDEO_SIZE = { width: 1080, height: 720 };
const SLOW_MO_MS = 120;
const HOLD_MS = 1500;
const CAPTION_READ_MS = 2200;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const MENU = 'Mention people, agents, tasks, wikis or documents';
const OWNER = { name: 'Ava Lindqvist', email: 'ava@harbourline.test', password: 'harbourline-evidence-only-1', org: 'Harbourline' };
const DEFTY_EMAIL = 'deft-agent@system.local';
const DEFTY_SLUG = 'defty-system';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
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
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: false });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(OWNER.email);
  await page.locator('#login-password').fill(OWNER.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

/** An API call with the signed-in person's own session, made from their page. */
const sessionCall = (page, method, apiPath) => page.evaluate(async ({ apiBase, method, apiPath }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(`${apiBase}${apiPath}`, { method, headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  return { status: response.status, text };
}, { apiBase, method, apiPath });
const apiResults = [];
/** GET `apiPath` as the signed-in person; keeps the raw answer as `file` in the pack. */
async function keepAnswer(page, apiPath, file) {
  const answer = await sessionCall(page, 'GET', apiPath);
  await writeFile(path.join(output, file), answer.text);
  apiResults.push({ call: `GET ${apiPath}`, status: answer.status, file });
  console.log('API', answer.status, apiPath, answer.text.slice(0, 300));
  let json = null;
  try { json = JSON.parse(answer.text); } catch { /* not JSON */ }
  return { status: answer.status, json, text: answer.text };
}
const lists = (answer, id) => Array.isArray(answer.json?.items) && answer.json.items.some((item) => item?.ref?.resource_id === id);

/** Runs the startup backfill once (apps/api/test/fixtures/run-defty-backfill-evidence.ts); the rows it made. */
function runBackfill() {
  const out = execFileSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/run-defty-backfill-evidence.ts'],
    { encoding: 'utf8', env: process.env });
  const line = out.trim().split('\n').reverse().find((entry) => entry.trim().startsWith('{'));
  if (!line) throw new Error(`The backfill printed no result: ${out.slice(-500)}`);
  return JSON.parse(line).made;
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = false, viewport = LAPTOP } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', colorScheme: 'light',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO_SIZE } } : {}),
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
        bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;padding:10px 16px;'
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
async function waitFor(what, read, until, seconds = 90) {
  let value;
  for (let attempt = 0; attempt < seconds; attempt += 1) {
    value = await read();
    if (until(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
}

// ---------- Pages ----------
const chatHref = (spaceId) => `${base}/chat?space=${encodeURIComponent(spaceId)}`;
const composer = (page) => page.locator('.deft-composer-editor[contenteditable=true]').first();
const mentionMenu = (page) => page.getByRole('listbox', { name: MENU });
async function openChat(page, spaceId) {
  await page.goto(chatHref(spaceId), { waitUntil: 'domcontentloaded' });
  await composer(page).waitFor();
  await page.waitForTimeout(1200);
}
/** Closes the @ list and empties the composer, so no "@Def" is kept as the chat's draft. */
async function clearBox(page, box) {
  await box.press('Escape');
  await box.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(600);
}
/** Types "@Def" and waits until the list shows Defty; returns the list's text. */
async function typeAtDef(page, box) {
  await box.pressSequentially('@Def', { delay: 120 });
  const menu = mentionMenu(page);
  await menu.waitFor({ state: 'visible', timeout: 20_000 });
  await menu.getByRole('option').filter({ hasText: 'Defty' }).first().waitFor({ timeout: 20_000 });
  return (await menu.innerText()).replace(/\s+/g, ' ');
}
/** Types "@Def" where Defty is expected to be missing; returns the list's text once it has settled. */
async function typeAtDefMissing(page, box) {
  await box.pressSequentially('@Def', { delay: 120 });
  const menu = mentionMenu(page);
  await menu.waitFor({ state: 'visible', timeout: 20_000 });
  await menu.getByText('No matching references').waitFor({ timeout: 20_000 });
  return (await menu.innerText()).replace(/\s+/g, ' ');
}
const deftyRow = async () => (await query(
  'SELECT id, is_active, is_deleted, updated_at FROM agent_employees WHERE org_id = $1 AND slug = $2', [orgId, DEFTY_SLUG]));

let failed = null;
let generalId = null;
let orgId = null;
let deftyId = null;
try {
  const [{ n: before }] = await query('SELECT count(*)::int AS n FROM orgs');
  check('The install starts with no workspace', before === 0, `${before} workspaces`);

  await journey('first-minute-defty', { video: true }, async (page) => {
    await page.goto(`${base}/signup`, { waitUntil: 'domcontentloaded' });
    await caption(page, 'A brand-new Deft install. Ava sets up her workspace, Harbourline.');
    await page.getByRole('button', { name: 'Create workspace' }).waitFor({ timeout: 60_000 });
    await page.getByPlaceholder('Full name').fill(OWNER.name);
    await page.getByPlaceholder('name@company.com').fill(OWNER.email);
    await page.locator('input[autocomplete="new-password"], input[type="password"]').first().fill(OWNER.password);
    await page.getByPlaceholder('Your team or company').fill(OWNER.org);
    const [made] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/signup'),
      page.getByRole('button', { name: 'Create workspace' }).click(),
    ]);
    check('The setup page makes the workspace', made.status() === 201, `HTTP ${made.status()}`);
    await page.waitForURL((url) => !url.pathname.includes('signup'), { timeout: 60_000 });

    [{ id: orgId }] = await query('SELECT id FROM orgs');
    [{ id: deftyId }] = await query('SELECT id FROM users WHERE email = $1', [DEFTY_EMAIL]);
    [{ id: generalId }] = await query(`SELECT id FROM spaces WHERE org_id = $1 AND name = 'general'`, [orgId]);
    const rows = await query('SELECT is_active FROM agent_employees WHERE org_id = $1 AND slug = $2', [orgId, DEFTY_SLUG]);
    check('Setting the workspace up makes Defty ready for @-mentions (one active Defty row)', rows.length === 1 && rows[0].is_active === true, JSON.stringify(rows));

    const capabilities = await keepAnswer(page, '/api/native-mentions/capabilities', 'api-capabilities-new-workspace.json');
    check('Capabilities answer {"enabled": true}', capabilities.status === 200 && capabilities.json?.enabled === true, capabilities.text);
    const search = await keepAnswer(page, '/api/native-mentions/search?q=Defty', 'api-search-defty-new-workspace.json');
    check('As the owner, GET /api/native-mentions/search?q=Defty lists Defty', search.status === 200 && lists(search, deftyId), search.text.slice(0, 300));

    await openChat(page, generalId);
    await caption(page, 'Straight away, in #general, she types "@Def". Defty is in the list.');
    const box = composer(page);
    await box.click();
    await box.pressSequentially('Hi ', { delay: 40 });
    const listed = await typeAtDef(page, box);
    check('Typing "@Def" lists Defty', listed.includes('Defty'), listed.slice(0, 300));
    check('The list does not say "No matching references"', !listed.includes('No matching references'), listed.slice(0, 300));
    await shot(page, 'at-def-lists-defty-laptop');

    await caption(page, 'She picks Defty and sends the message.');
    await mentionMenu(page).getByRole('option').filter({ hasText: 'Defty' }).first().click();
    await page.waitForTimeout(400);
    await box.pressSequentially(' can you say hello?', { delay: 30 });
    await box.press('Enter');

    const sent = await waitFor('the message', () => query(
      'SELECT id, content FROM messages WHERE space_id = $1 AND parent_id IS NULL ORDER BY created_at DESC LIMIT 1', [generalId]),
    (found) => found.length === 1, 30);
    check('The sent message carries a mention of Defty', sent[0].content.includes(deftyId), sent[0].content.slice(0, 200));

    await caption(page, 'Defty answers in the thread. No AI model in this test, so it says so.');
    const reply = await waitFor('Defty\'s answer', () => query(
      'SELECT content FROM messages WHERE parent_id = $1 AND user_id = $2 ORDER BY created_at LIMIT 1', [sent[0].id, deftyId]),
    (found) => found.length === 1, 120);
    check('Defty answers the mention in its thread', reply[0].content.trim().length > 0, reply[0].content.slice(0, 200));

    const threadLink = page.getByText(/1 thread reply/).first();
    try {
      await threadLink.waitFor({ timeout: 20_000 });
    } catch {
      await openChat(page, generalId);
      await threadLink.waitFor({ timeout: 30_000 });
    }
    await threadLink.click();
    const snippet = reply[0].content.replace(/\s+/g, ' ').trim().slice(0, 24);
    await page.getByText(snippet, { exact: false }).last().waitFor({ timeout: 30_000 });
    check('Defty\'s answer shows in the thread', (await pageText(page)).includes(snippet), snippet);
    await shot(page, 'defty-answers-laptop');
  });

  await journey('phone-at-def', { viewport: PHONE, video: true }, async (page) => {
    await signIn(page);
    await openChat(page, generalId);
    await caption(page, 'On a phone: Ava types "@Def" in #general. Defty is in the list.');
    const box = composer(page);
    await box.click();
    const listed = await typeAtDef(page, box);
    check('Phone 390: typing "@Def" lists Defty', listed.includes('Defty'), listed.slice(0, 300));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('Phone 390: nothing scrolls sideways', overflow <= 0, `${overflow}px`);
    await shot(page, 'at-def-lists-defty-phone-390');
    await caption(page, 'She picks Defty and sends.');
    await mentionMenu(page).getByRole('option').filter({ hasText: 'Defty' }).first().click();
    await page.waitForTimeout(400);
    await box.pressSequentially(' thanks!', { delay: 40 });
    await box.press('Enter');
    const sent = await waitFor('the phone message', () => query(
      `SELECT id, content FROM messages WHERE space_id = $1 AND parent_id IS NULL AND content LIKE '%thanks!%' ORDER BY created_at DESC LIMIT 1`, [generalId]),
    (found) => found.length === 1, 30);
    check('Phone 390: the sent message carries a mention of Defty', sent[0].content.includes(deftyId), sent[0].content.slice(0, 200));
    // Let Defty finish answering before the next part changes its row.
    await waitFor('Defty\'s answer to the phone message', () => query(
      'SELECT id FROM messages WHERE parent_id = $1 AND user_id = $2 LIMIT 1', [sent[0].id, deftyId]),
    (found) => found.length === 1, 120);
    check('Phone 390: Defty answers this mention too', true);
  });

  // The existing-workspace case: a workspace made before the fix has no Defty row.
  await journey('existing-workspace', {}, async (page) => {
    await query('DELETE FROM agent_employees WHERE org_id = $1 AND slug = $2', [orgId, DEFTY_SLUG]);
    check('As before the fix, the workspace has no Defty row', (await deftyRow()).length === 0);
    await signIn(page);
    const before = await keepAnswer(page, '/api/native-mentions/search?q=Defty', 'api-search-defty-before-backfill.json');
    check('Without the row, search?q=Defty finds no Defty (the reported bug)', before.status === 200 && !lists(before, deftyId), before.text.slice(0, 300));
    await openChat(page, generalId);
    let box = composer(page);
    await box.click();
    const missing = await typeAtDefMissing(page, box);
    check('Without the row, "@Def" says "No matching references"', missing.includes('No matching references') && !missing.includes('Defty'), missing);
    await shot(page, 'existing-workspace-before-backfill');
    await clearBox(page, box);

    const first = runBackfill();
    const afterFirst = await deftyRow();
    check('The backfill, run once, makes one Defty row', first === 1 && afterFirst.length === 1 && afterFirst[0].is_active === true, `made ${first}; ${JSON.stringify(afterFirst)}`);
    const second = runBackfill();
    const afterSecond = await deftyRow();
    check('Run again, it makes nothing and changes nothing', second === 0 && JSON.stringify(afterSecond) === JSON.stringify(afterFirst), `made ${second}; ${JSON.stringify(afterSecond)}`);
    const after = await keepAnswer(page, '/api/native-mentions/search?q=Defty', 'api-search-defty-after-backfill.json');
    check('After the backfill, search?q=Defty lists Defty', after.status === 200 && lists(after, deftyId), after.text.slice(0, 300));
    await openChat(page, generalId);
    box = composer(page);
    await box.click();
    const listed = await typeAtDef(page, box);
    check('After the backfill, "@Def" lists Defty', listed.includes('Defty'), listed.slice(0, 300));
    await shot(page, 'existing-workspace-after-backfill');
    await clearBox(page, box);

    // Defty turned off (its row inactive): the backfill leaves it off, and search does not offer it.
    await query('UPDATE agent_employees SET is_active = false WHERE org_id = $1 AND slug = $2', [orgId, DEFTY_SLUG]);
    const off = await deftyRow();
    const third = runBackfill();
    const offAfter = await deftyRow();
    check('A Defty turned off stays off through the backfill', third === 0 && offAfter.length === 1 && offAfter[0].is_active === false
      && JSON.stringify(offAfter) === JSON.stringify(off), `made ${third}; ${JSON.stringify(offAfter)}`);
    const offSearch = await keepAnswer(page, '/api/native-mentions/search?q=Defty', 'api-search-defty-turned-off.json');
    check('A Defty turned off is not listed by search?q=Defty', offSearch.status === 200 && !lists(offSearch, deftyId), offSearch.text.slice(0, 300));
    await openChat(page, generalId);
    box = composer(page);
    await clearBox(page, box);
    const offList = await typeAtDefMissing(page, box);
    check('A Defty turned off is not offered by "@Def"', offList.includes('No matching references') && !offList.includes('Defty'), offList);
    await shot(page, 'existing-workspace-defty-turned-off');
    await clearBox(page, box);
    await writeFile(path.join(output, 'backfill-runs.json'), JSON.stringify({
      runs: [{ run: 1, made: first }, { run: 2, made: second }, { run: 3, after_turning_defty_off: true, made: third }],
      row_after_run_1: afterFirst, row_after_run_2: afterSecond, row_turned_off: off, row_after_run_3: offAfter,
    }, null, 2));
  });

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 889,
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
console.log(`Defty mention search evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
