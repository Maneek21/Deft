// Browser evidence for #858: tagging a person in a task description or a wiki
// page tells them when it is saved, with no "Notify mentions" button.
// - Task description: Jordan tags Sam with the @ picker and stops typing. The
//   description autosaves; Sam is told about 8 s later, not before.
// - Wiki page: Jordan tags Sam and presses Save; Sam is told at once.
// Sam's Inbox shows both. Timing is read from the delivery rows the publication
// writes. Runs on GitHub Actions only, against the made-up native mention
// workspace (apps/api/test/fixtures/seed-native-mention-evidence.ts).
// One captioned video per person, screenshots; summary.json lists each check
// and the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_MENTION_FIXTURE_PATH;
const output = process.env.DEFT_MENTIONS_ON_SAVE_EVIDENCE_DIR;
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
const choose = async (page, editor, query, label) => {
  await editor.pressSequentially('@' + query, { delay: 90 });
  const menu = page.getByRole('listbox', { name: PICKER });
  await menu.waitFor({ state: 'visible', timeout: 15_000 });
  await menu.getByRole('option').filter({ hasText: label }).first().click();
  await page.waitForTimeout(300);
};

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
/** When Sam was told about a source: the delivery rows its publication wrote, with the database's clock. */
const toldSam = (sourceId) => query(
  `SELECT d.created_at, extract(epoch FROM d.created_at) * 1000 AS at_ms FROM native_mention_deliveries d
     JOIN native_reference_states s ON s.id = d.source_state_id
    WHERE s.source_id = $1 AND d.recipient_user_id = $2 ORDER BY d.created_at`, [sourceId, fixture.samId]);
const dbNow = async () => Number((await query('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms'))[0].ms);
const publishJobs = (sourceId) => query(
  `SELECT created_at, run_at, extract(epoch FROM (run_at - created_at)) AS delay_s, status FROM job_queue
    WHERE name = 'native-mention-publish' AND data->'source'->>'id' = $1 ORDER BY created_at`, [sourceId]);

let failed = null;
const jordan = await personPage('jordan');
const sam = await personPage('sam');
try {
  await signIn(sam.page, fixture.samEmail);
  await sam.page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await caption(sam.page, 'Sam, in a made-up workspace, has the Inbox open. Nobody has tagged Sam yet.', 0);

  // ---------- Task description: told about 8 s after Jordan stops typing ----------
  await signIn(jordan.page, fixture.ownerEmail);
  await jordan.page.goto(`${base}/tasks?task=${fixture.taskId}`, { waitUntil: 'domcontentloaded' });
  const description = jordan.page.locator('[contenteditable=true]').first();
  await description.waitFor();
  await jordan.page.waitForTimeout(700);
  check('The task page has no Notify mentions button',
    await jordan.page.getByRole('button', { name: 'Notify mentions', exact: true }).count() === 0);
  await caption(jordan.page, 'Jordan opens a task and tags Sam in its description with the @ picker. There is no Notify button.');
  check('Sam has not been told about the task yet', (await toldSam(fixture.taskId)).length === 0);
  // Every description save the page makes, with when it was answered (the runner's clock,
  // which the database on the same runner shares).
  const saves = [];
  jordan.page.on('response', (response) => {
    if (response.request().method() === 'PATCH' && response.url().endsWith(`/api/tasks/${fixture.taskId}`)) {
      saves.push({ at: Date.now(), status: response.status() });
    }
  });
  await description.fill('Release review by ');
  await choose(jordan.page, description, 'Sam', /^Sam$/);
  await description.pressSequentially(' before Friday.', { delay: 60 });
  // The description saves itself about 0.8 s after the last keystroke; wait until no save for 2 s.
  for (let waited = 0; waited < 20_000; waited += 250) {
    if (saves.length && Date.now() - saves.at(-1).at > 2000) break;
    await jordan.page.waitForTimeout(250);
  }
  const savedAt = saves.at(-1)?.at ?? 0;
  facts.descriptionSaves = saves.length;
  check('The description saved itself (no button pressed)', saves.length > 0 && saves.every((save) => save.status === 200), JSON.stringify(saves));
  const clockGap = Math.abs(await dbNow() - Date.now());
  check('The runner and the database share a clock (within 1 s)', clockGap < 1000, `${clockGap} ms`);
  await caption(jordan.page, 'Jordan stops typing. The description has saved itself. Sam is not told yet...', 0);
  await shot(jordan.page, 'task-tagged-no-button');

  await jordan.page.waitForTimeout(Math.max(0, savedAt + 5000 - Date.now()));
  const early = await toldSam(fixture.taskId);
  facts.toldAfter5s = early.length;
  check('5 s after the last save, Sam has not been told', early.length === 0, JSON.stringify(early));

  let told = [];
  for (let attempt = 0; attempt < 60 && told.length === 0; attempt += 1) {
    await jordan.page.waitForTimeout(500);
    told = await toldSam(fixture.taskId);
  }
  check('Sam is told once about the task', told.length === 1, JSON.stringify(told));
  const delay = Math.round((Number(told[0].at_ms) - savedAt) / 100) / 10;
  facts.taskToldSecondsAfterSave = delay;
  facts.taskPublishJobs = await publishJobs(fixture.taskId);
  check('Sam is told about 8 s after the last save (7.5 to 25 s; the worker picks up due jobs on its own schedule)', delay >= 7.5 && delay <= 25, `${delay} s`);
  check('Every task publication was queued with an 8 s delay',
    facts.taskPublishJobs.length > 0 && facts.taskPublishJobs.every((job) => Math.abs(Number(job.delay_s) - 8) < 0.5),
    JSON.stringify(facts.taskPublishJobs));
  await caption(jordan.page, `Sam was told ${delay} s after Jordan's last save.`, 0);

  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.getByText('Jordan mentioned you in task', { exact: true }).first().waitFor();
  await caption(sam.page, `Sam's Inbox: "Jordan mentioned you in task", about 8 s after Jordan stopped typing.`, 1500);
  await shot(sam.page, 'sam-told-about-task');

  // ---------- Wiki page: told at once on Save ----------
  await jordan.page.goto(`${base}/knowledge?slug=${fixture.wikiSlug}`, { waitUntil: 'domcontentloaded' });
  await jordan.page.getByRole('button', { name: 'Edit', exact: true }).click();
  const wiki = jordan.page.locator('textarea');
  await caption(jordan.page, 'Jordan edits a wiki page, tags Sam and presses Save.');
  await wiki.fill('Launch checklist owner: ');
  await choose(jordan.page, wiki, 'Sam', /^Sam$/);
  check('Sam has not been told about the wiki page yet', (await toldSam(fixture.wikiId)).length === 0);
  const [wikiSaved] = await Promise.all([
    jordan.page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes('/api/wiki/')),
    jordan.page.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  const wikiSavedAt = Date.now();
  check('The wiki page saved', wikiSaved.ok(), wikiSaved.status());
  check('The wiki page has no Notify mentions button',
    await jordan.page.getByRole('button', { name: 'Notify mentions', exact: true }).count() === 0);
  let wikiTold = [];
  for (let attempt = 0; attempt < 40 && wikiTold.length === 0; attempt += 1) {
    await jordan.page.waitForTimeout(250);
    wikiTold = await toldSam(fixture.wikiId);
  }
  check('Sam is told once about the wiki page', wikiTold.length === 1, JSON.stringify(wikiTold));
  const wikiDelay = Math.round((Number(wikiTold[0].at_ms) - wikiSavedAt) / 100) / 10;
  facts.wikiToldSecondsAfterSave = wikiDelay;
  check('Sam is told at once after Save (within 5 s)', wikiDelay <= 5, `${wikiDelay} s`);
  await caption(jordan.page, `Saved. Sam was told ${wikiDelay} s later.`, 1200);
  await shot(jordan.page, 'wiki-saved-no-button');

  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.getByText('Jordan mentioned you in wiki page', { exact: true }).first().waitFor();
  await caption(sam.page, `Sam's Inbox: "Jordan mentioned you in wiki page", right after Jordan pressed Save.`, 1500);
  await shot(sam.page, 'sam-told-about-wiki');

  // ---------- Saving again tells nobody again ----------
  await jordan.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await wiki.fill((await wiki.inputValue()) + ' Checked on Friday.');
  await jordan.page.getByRole('button', { name: 'Save', exact: true }).click();
  await jordan.page.waitForTimeout(3000);
  check('Saving the page again with the same tag tells Sam nothing new', (await toldSam(fixture.wikiId)).length === 1);
  await caption(jordan.page, 'Jordan saves the page again with the same tag. Sam is not told twice.', 1500);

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
    pr: 858,
    statement: "You're told about 8 s after you stop typing (task descriptions); at once on Save (wiki pages).",
    facts,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Mentions-on-save evidence passed: ${checks.length} checks, ${screenshots.length} screenshots.`);
