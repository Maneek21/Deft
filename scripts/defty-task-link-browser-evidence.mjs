// Browser evidence for #761: Defty's proposal "create a task and link it to
// the Acme Hosting record" waits in the person's Inbox as one card that names
// the task and the App record it will be linked to; one approval creates the
// task and links it; the task shows the record under App records, and the
// record shows the task under Linked tasks. Runs on GitHub Actions only,
// against a made-up workspace (apps/api/test/fixtures/seed-defty-task-link-evidence.ts).
// No AI model runs: the seed makes the proposal the way Defty's chat does.
//
// One continuous video (desktop, light) plus an unrecorded phone-width shot
// of the card. Every screenshot is taken only after what it shows has been
// checked. summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_TASK_LINK_FIXTURE_PATH;
const output = process.env.DEFT_TASK_LINK_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 200;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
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
/** Hold the finished step on screen, then take the picture without the caption bar. */
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
/** The page's own text, without the caption bar. */
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});
const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ');

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(fixture.person.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

const card = (page) => page.locator(`#approval-${fixture.actionId}`);
const linkChip = `Links to ${fixture.record.title}`;
const taskHref = `${base}/tasks?project=${encodeURIComponent(fixture.projectId)}&task=${fixture.prefix}-1`;
const recordHref = `${base}/modules/${fixture.slug}/${fixture.collectionKey}/${fixture.record.id}`;

/** The pending card names the task and the record it will be linked to. */
async function checkCard(page, where) {
  await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
  await card(page).waitFor();
  await card(page).scrollIntoViewIfNeeded();
  const text = await textOf(card(page));
  check(`${where}: Defty's card names the task "${fixture.taskTitle}"`, text.includes(fixture.taskTitle), text);
  check(`${where}: the card says it links to ${fixture.record.title}`, text.includes(linkChip), text);
  check(`${where}: the card names no other record`, !text.includes(fixture.otherRecordTitle), text);
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP } = {}, run) {
  const context = await browser.newContext({
    viewport,
    locale: 'en-US',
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

let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page);
    for (const url of [`${base}/inbox`, `${base}/tasks?project=${encodeURIComponent(fixture.projectId)}`, recordHref]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
    }
  });

  // The card at phone width, while it is still waiting (unrecorded).
  await journey('phone-card', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page);
    await checkCard(page, 'Phone');
    const box = await card(page).boundingBox();
    check('Phone: the card fits the screen width', box !== null && box.x >= 0 && box.x + box.width <= PHONE.width + 1, JSON.stringify(box));
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-inbox-card');
  });

  await journey('defty-task-link', {}, async (page) => {
    await caption(page, `${fixture.person.name} asked Defty: create a task to call Acme Hosting about the renewal, and link it to the Acme Hosting record`);
    await signIn(page);

    // 1. One card: the task, and the record it will be linked to.
    await caption(page, 'Her Inbox: one card from Defty, naming the task and the App record it will be linked to');
    await checkCard(page, 'Inbox');
    await shot(page, 'inbox-card-links-to-record');

    // 2. One approval creates the task and links it.
    await caption(page, 'She approves once: Defty creates the task and links it to Acme Hosting');
    const button = card(page).getByRole('button', { name: /^Approve/ });
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/agent/actions/${fixture.actionId}/approve`),
      button.click(),
    ]);
    const body = await response.json().catch(() => ({}));
    const answer = JSON.stringify(body);
    check('Approve answers 200 with the new task and its link (edge_id), no error', response.status() === 200 && /"linked_record"/.test(answer) && /"edge_id"/.test(answer)
      && !/"linked_record":\{[^}]*"error"/.test(answer), `${response.status()} ${answer.slice(0, 400)}`);
    await card(page).waitFor({ state: 'detached' });
    check('The card has left Needs you', await card(page).count() === 0);

    // 3. The task shows the record under App records.
    await caption(page, `The new task ${fixture.prefix}-1 lists Acme Hosting under App records`);
    await page.goto(taskHref, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^References/ }).first().click();
    const records = page.locator('section[aria-label="App records"]').first();
    await records.getByText(fixture.record.title, { exact: true }).waitFor();
    await records.scrollIntoViewIfNeeded();
    const recordsText = await textOf(records);
    check(`Task ${fixture.prefix}-1: App records lists ${fixture.record.title} (${fixture.appName})`, recordsText.includes(fixture.record.title) && recordsText.includes(fixture.appName), recordsText);
    check(`Task ${fixture.prefix}-1: no other record is linked`, !recordsText.includes(fixture.otherRecordTitle), recordsText);
    check(`Task ${fixture.prefix}-1 is "${fixture.taskTitle}"`, (await pageText(page)).includes(fixture.taskTitle));
    await shot(page, 'task-shows-app-record');

    // 4. The record shows the task under Linked tasks.
    await caption(page, `The Acme Hosting record in ${fixture.appName} lists the task under Linked tasks`);
    await page.goto(recordHref, { waitUntil: 'domcontentloaded' });
    const tasksSection = page.locator('section[aria-label="Linked tasks"]').first();
    await tasksSection.getByText(fixture.taskTitle).first().waitFor();
    await tasksSection.scrollIntoViewIfNeeded();
    const tasksText = await textOf(tasksSection);
    check(`Record ${fixture.record.title}: Linked tasks lists ${fixture.prefix}-1 "${fixture.taskTitle}"`, tasksText.includes(fixture.taskTitle) && tasksText.includes(`${fixture.prefix}-1`), tasksText);
    await shot(page, 'record-shows-linked-task');
    await caption(page, 'One approval: one new task, linked both ways to the App record');
    await page.waitForTimeout(1500);
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 761,
    actionId: fixture.actionId,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Defty task-link evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
