// Browser evidence for #861: with native mentions on, a task description tags
// people only with the @ picker. Plain text that reads "@Sam" files no alert,
// on any autosave; a tag picked with the @ picker tells Sam once.
// - Jordan types "@Sam" as plain text (the picker closed with Escape) and keeps
//   typing; the description autosaves. Sam gets no notification of any kind.
// - Jordan then tags Sam with the @ picker. Sam is told once, about 8 s later,
//   and the Inbox shows it.
// Notifications are read from the database (the Inbox hides the old plain-text
// alert, so only the rows show whether one was filed). Runs on GitHub Actions
// only, against the made-up native mention workspace
// (apps/api/test/fixtures/seed-native-mention-evidence.ts).
// One captioned video per person, screenshots; summary.json lists each check
// and the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_MENTION_FIXTURE_PATH;
const output = process.env.DEFT_DESCRIPTION_MENTIONS_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 60;
const CAPTION_READ_MS = 2200;
const PICKER = 'Mention people, agents, tasks, wikis or documents';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const facts = {};
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};

const captionText = new WeakMap();
const applyCaption = (page, text) => page.evaluate((value) => {
  sessionStorage.setItem('evidence-caption', value);
  window.__paintEvidenceCaption?.();
}, text).catch(() => undefined);
const caption = async (page, text, read = CAPTION_READ_MS) => {
  captionText.set(page, text);
  await applyCaption(page, text);
  if (read) await page.waitForTimeout(read);
};
const shot = async (page, name) => {
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });
async function personPage(name) {
  const context = await browser.newContext({ viewport: DESKTOP, locale: 'en-US',
    recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO } });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript(() => { try { localStorage.setItem('deft-theme', 'light'); } catch { /* storage not ready */ } });
  await context.addInitScript(() => {
    window.__paintEvidenceCaption = () => {
      if (!document.body) return;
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
    setInterval(window.__paintEvidenceCaption, 300);
  });
  const page = await context.newPage();
  page.on('domcontentloaded', () => { const text = captionText.get(page); if (text !== undefined) void applyCaption(page, text); });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  return { context, page, name };
}
async function closePerson({ context, page, name }) {
  const recording = page.video();
  await context.close();
  if (recording) await recording.saveAs(path.join(output, 'videos', `${name}.webm`)).catch(() => undefined);
}

async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
/** Every notification Sam has had since the journey started, of any kind. */
const samNotifications = (since) => query(
  `SELECT type, title, metadata, created_at FROM notifications
    WHERE user_id = $1 AND created_at >= to_timestamp($2 / 1000.0) ORDER BY created_at`, [fixture.samId, since]);
/** Native tag deliveries to Sam for the task. */
const toldSam = () => query(
  `SELECT d.created_at FROM native_mention_deliveries d
     JOIN native_reference_states s ON s.id = d.source_state_id
    WHERE s.source_id = $1 AND d.recipient_user_id = $2`, [fixture.taskId, fixture.samId]);
const savedDescription = async () => (await query('SELECT description FROM tasks WHERE id = $1', [fixture.taskId]))[0]?.description ?? '';
const dbNow = async () => Number((await query('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms'))[0].ms);

let failed = null;
const jordan = await personPage('jordan');
const sam = await personPage('sam');
try {
  check('Native mentions are on for this run', process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true');
  await signIn(sam.page, fixture.samEmail);
  await sam.page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await caption(sam.page, 'Sam, in a made-up workspace, has the Inbox open. Nobody has tagged Sam yet.', 0);

  await signIn(jordan.page, fixture.ownerEmail);
  await jordan.page.goto(`${base}/tasks?task=${fixture.taskId}`, { waitUntil: 'domcontentloaded' });
  const description = jordan.page.locator('[contenteditable=true]').first();
  await description.waitFor();
  await jordan.page.waitForTimeout(700);
  const start = await dbNow();
  const saves = [];
  jordan.page.on('response', (response) => {
    if (response.request().method() === 'PATCH' && response.url().endsWith(`/api/tasks/${fixture.taskId}`)) {
      saves.push({ at: Date.now(), status: response.status() });
    }
  });
  // The description saves itself about 0.8 s after the last keystroke. Wait for
  // a save answered after this burst of typing ended (up to 10 s), then until
  // no save for 2 s; an earlier burst's save does not count.
  // When each burst of typing ended, kept with every save's answer time: a save
  // answered while keys were still going in would show up between them.
  facts.typingEnded = [];
  facts.saves = saves;
  const quiet = async () => {
    const typedAt = Date.now();
    facts.typingEnded.push(typedAt);
    for (let waited = 0; waited < 10_000 && !saves.some((save) => save.at >= typedAt); waited += 250) {
      await jordan.page.waitForTimeout(250);
    }
    for (let waited = 0; waited < 20_000; waited += 250) {
      if (saves.length && Date.now() - saves.at(-1).at > 2000) break;
      await jordan.page.waitForTimeout(250);
    }
  };

  // ---------- Plain text "@Sam": no alert ----------
  await caption(jordan.page, 'Jordan types "@Sam" as plain text in a task description, closing the @ picker, and keeps typing.');
  await description.fill('Release review ');
  await description.pressSequentially('@Sam', { delay: 90 });
  await jordan.page.keyboard.press('Escape');
  await description.pressSequentially(' please check the notes', { delay: 70 });
  await quiet();
  await description.pressSequentially(' before Friday.', { delay: 70 });
  await quiet();
  const plainSaves = saves.length;
  facts.plainSaves = plainSaves;
  check('The description saved itself more than once while Jordan typed', plainSaves >= 2 && saves.every((save) => save.status === 200),
    JSON.stringify(saves));
  const plainText = await savedDescription();
  facts.plainDescription = plainText;
  check('The saved description has "@Sam" as plain text, with no picker tag', plainText.includes('@Sam') && !plainText.includes('[[deft:person:') && !plainText.includes('data-deft-ref-kind'),
    plainText);
  await caption(jordan.page, 'The description has saved itself several times with "@Sam" typed as text.', 0);
  await shot(jordan.page, 'plain-at-sam-typed');
  // Longer than the 8 s a picker tag waits, so anything queued would have run.
  await jordan.page.waitForTimeout(Math.max(0, saves.at(-1).at + 12_000 - Date.now()));
  const afterPlain = await samNotifications(start);
  facts.notificationsAfterPlainText = afterPlain;
  check('12 s after the last save, Sam has no notification of any kind', afterPlain.length === 0, JSON.stringify(afterPlain));
  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.waitForTimeout(1500);
  check(`Sam's Inbox shows nothing from Jordan`, (await sam.page.getByText('Jordan mentioned you', { exact: false }).count()) === 0);
  await caption(sam.page, `Sam's Inbox: nothing. Plain text "@Sam" is not a tag, and no alert was filed.`, 1500);
  await shot(sam.page, 'sam-not-told-for-plain-text');

  // ---------- A picked tag: told once ----------
  await caption(jordan.page, 'Jordan now tags Sam with the @ picker and stops typing.');
  await description.press('End');
  await description.pressSequentially(' Owner: ', { delay: 70 });
  await description.pressSequentially('@Sam', { delay: 90 });
  const menu = jordan.page.getByRole('listbox', { name: PICKER });
  await menu.waitFor({ state: 'visible', timeout: 15_000 });
  await menu.getByRole('option').filter({ hasText: /^Sam$/ }).first().click();
  await jordan.page.waitForTimeout(300);
  await quiet();
  const taggedText = await savedDescription();
  // The description stores a picked person as <span data-deft-ref-kind="person" data-deft-ref-id="…">.
  check('The saved description now carries a picker tag for Sam', (taggedText.includes(`data-deft-ref-kind="person" data-deft-ref-id="${fixture.samId}"`)
    || taggedText.includes(`[[deft:person:${fixture.samId}]]`)), taggedText);
  let told = [];
  for (let attempt = 0; attempt < 60 && told.length === 0; attempt += 1) {
    await jordan.page.waitForTimeout(500);
    told = await toldSam();
  }
  check('Sam is told once about the task', told.length === 1, JSON.stringify(told));
  await jordan.page.waitForTimeout(3000);
  const afterTag = await samNotifications(start);
  facts.notificationsAfterTag = afterTag.map((row) => ({ type: row.type, title: row.title }));
  check('Sam has exactly one notification: the tag, not one per autosave', afterTag.length === 1, JSON.stringify(facts.notificationsAfterTag));
  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.getByText('Jordan mentioned you in task', { exact: true }).first().waitFor();
  check(`Sam's Inbox shows the tag once`, (await sam.page.getByText('Jordan mentioned you in task', { exact: true }).count()) === 1);
  await caption(sam.page, `Sam's Inbox: "Jordan mentioned you in task", once, for the tag Jordan picked.`, 1500);
  await shot(sam.page, 'sam-told-once-for-tag');

  // ---------- The tag as each person sees it: Sam's name, not the stored "@Person" ----------
  // The saved HTML keeps a neutral placeholder label; the editor draws the chip
  // from the tagged person's id. Read the chip in the description as shown.
  const chipAsShown = async (page) => {
    // The description editor's root, editable or not (Sam may only read it).
    const editor = page.locator('.ProseMirror').first();
    await editor.waitFor();
    const chip = editor.locator('[data-node-view-wrapper], span[contenteditable="false"]').last();
    await chip.waitFor();
    for (let waited = 0; waited < 15_000 && (await chip.innerText()).includes('@…'); waited += 250) {
      await page.waitForTimeout(250);
    }
    return { chip: (await chip.innerText()).trim(), text: await editor.innerText() };
  };
  const jordanSees = await chipAsShown(jordan.page);
  facts.jordanSees = jordanSees;
  check('Jordan sees the tag as "@Sam", not "@Person"', jordanSees.chip === '@Sam' && !jordanSees.text.includes('@Person'),
    JSON.stringify(jordanSees));
  await caption(jordan.page, 'Jordan sees the tag in the description as Sam\'s name: @Sam.', 1200);
  await shot(jordan.page, 'jordan-sees-sam-chip');
  await sam.page.goto(`${base}/tasks?task=${fixture.taskId}`, { waitUntil: 'domcontentloaded' });
  const samSees = await chipAsShown(sam.page);
  facts.samSees = samSees;
  check('Sam sees the tag as "@Sam", not "@Person"', samSees.chip === '@Sam' && !samSees.text.includes('@Person'),
    JSON.stringify(samSees));
  await caption(sam.page, 'Sam opens the task: the tag reads @Sam.', 1200);
  await shot(sam.page, 'sam-sees-sam-chip');

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
  await jordan.page.screenshot({ path: path.join(output, 'failure-jordan.png'), fullPage: true }).catch(() => undefined);
  await sam.page.screenshot({ path: path.join(output, 'failure-sam.png'), fullPage: true }).catch(() => undefined);
} finally {
  await closePerson(jordan);
  await closePerson(sam);
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 861,
    statement: 'With native mentions on, only a tag picked with @ tells a person; "@Name" typed as text files no alert.',
    facts,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Description mentions evidence passed: ${checks.length} checks, ${screenshots.length} screenshots.`);
