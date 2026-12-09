// Browser evidence for #735: a bulk import that fails part-way is settled as
// failed with its progress, is not offered for approval again, and nothing
// answers 500; an import refused before it starts (the agent's daily actions
// used up) stays pending, and once the budget is back, approving it again
// imports both rows once. Runs on GitHub Actions only, against a made-up
// workspace (apps/api/test/fixtures/seed-bulk-failure-evidence.ts).
//
// One continuous video (desktop, light). Every screenshot is taken only after
// what it shows has been checked. summary.json lists each check; the process
// exits non-zero if one fails.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_BULK_FAILURE_FIXTURE_PATH;
const output = process.env.DEFT_BULK_FAILURE_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 300;
const HOLD_MS = 4000;
const CAPTION_READ_MS = 2500;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 120;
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
const visibleCount = (page, text) => page.locator('body > :not(#evidence-caption)').getByText(text, { exact: true }).filter({ visible: true }).count();
const cardText = async (card) => (await card.innerText()).replace(/\s+/g, ' ');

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

/** Approve through the card's own button; returns the answer of the approve route. */
async function approveOnCard(page, actionId) {
  const card = page.locator(`#approval-${actionId}`);
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  const button = card.getByRole('button', { name: /^Approve/ });
  await button.waitFor();
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/agent/actions/${actionId}/approve`),
    button.click(),
  ]);
  const body = await response.json().catch(() => ({}));
  return { status: response.status(), body };
}

/** The approve route called again directly, as a stale tab or a double click would. */
const approveAgainDirect = (page, actionId) => page.evaluate(async (url) => {
  const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token') ?? ''}`, 'Content-Type': 'application/json' }, body: '{}' });
  return { status: response.status, body: await response.json().catch(() => null) };
}, `${apiBase}/api/agent/actions/${actionId}/approve`);

const appHref = `${base}/modules/${fixture.slug}/${fixture.collectionKey}`;
async function appSerials(page) {
  await page.goto(appHref, { waitUntil: 'domcontentloaded' });
  await page.getByText('All assets').first().waitFor();
  await page.waitForTimeout(1500);
  const all = [...fixture.deftyRows, ...fixture.agentRows].map((row) => row.serial);
  const shown = {};
  for (const serial of all) shown[serial] = await visibleCount(page, serial);
  return shown;
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true } = {}, run) {
  const context = await browser.newContext({
    viewport: DESKTOP,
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
const [first, second, third] = fixture.deftyRows;
const [agentA, agentB] = fixture.agentRows;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page);
    for (const url of [`${base}/inbox`, appHref]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
    }
  });

  await journey('bulk-import-failure', {}, async (page) => {
    await caption(page, `${fixture.person.name} signs in to Deft`);
    await signIn(page);

    // 1. Two imports wait for her.
    await caption(page, 'Her Inbox, Needs you: Defty\'s 3-row import and Scout Agent\'s 2-row import');
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const deftyCard = page.locator(`#approval-${fixture.deftyActionId}`);
    const agentCard = page.locator(`#approval-${fixture.agentActionId}`);
    await deftyCard.waitFor();
    await agentCard.waitFor();
    check('Inbox: Defty\'s import of 3 rows waits under Needs you', /Import 3 Assets records/.test(await cardText(deftyCard)), await cardText(deftyCard));
    check('Inbox: Scout Agent\'s import of 2 rows waits under Needs you', /Import 2 Assets records/.test(await cardText(agentCard)), await cardText(agentCard));
    await shot(page, 'inbox-two-imports');

    // 2. Defty's import stops at row 2.
    await caption(page, `She approves Defty's import. Row 2 (${second.serial}) cannot be saved, so the import stops there`);
    const failedAnswer = await approveOnCard(page, fixture.deftyActionId);
    check('Approve answers 200 with "failed" and where it stopped, not 500',
      failedAnswer.status === 200 && failedAnswer.body.status === 'failed' && failedAnswer.body.retryable === undefined
        && /stopped at row 2/.test(failedAnswer.body.error ?? ''), `${failedAnswer.status} ${JSON.stringify(failedAnswer.body).slice(0, 300)}`);
    // The Inbox takes it out of Needs you and reports where it stopped under Updates.
    await deftyCard.waitFor({ state: 'detached' });
    const failureNote = page.getByText(/stopped at row 2/).first();
    await failureNote.waitFor();
    await failureNote.scrollIntoViewIfNeeded();
    const failedText = await pageText(page);
    check('The Inbox says the import could not run and stopped at row 2', /could not run/.test(failedText) && /stopped at row 2/.test(failedText), failedText.slice(0, 400));
    check('The failed import is no longer offered with an Approve button', await page.locator(`#approval-${fixture.deftyActionId}`).count() === 0);
    await shot(page, 'import-failed-at-row-2');

    // 3. It is not offered again, and approving it again by hand never answers 500.
    await caption(page, 'After a reload, the failed import is no longer offered for approval');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await agentCard.waitFor();
    check('Needs you no longer lists the failed import', await page.locator(`#approval-${fixture.deftyActionId}`).count() === 0);
    const again = await approveAgainDirect(page, fixture.deftyActionId);
    check('Approving it again directly answers 200 "failed" (no 500) and runs nothing', again.status === 200 && again.body?.status === 'failed',
      `${again.status} ${JSON.stringify(again.body).slice(0, 300)}`);
    await caption(page, `${fixture.appName}: the progress is kept. Row 1 (${first.serial}) was imported before the stop`);
    const afterFailure = await appSerials(page);
    check(`App: ${first.serial} once; ${second.serial} and ${third.serial} not imported`,
      afterFailure[first.serial] === 1 && afterFailure[second.serial] === 0 && afterFailure[third.serial] === 0, JSON.stringify(afterFailure));
    await shot(page, 'app-progress-kept');

    // 4. Scout Agent's import is refused before it starts: it stays pending.
    await caption(page, 'Scout Agent has used up today\'s actions. She approves its import anyway');
    execFileSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/seed-bulk-failure-evidence.ts', '--use-up-budget'], { stdio: 'inherit', env: process.env });
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const budgetAnswer = await approveOnCard(page, fixture.agentActionId);
    check('Approve answers 200 "pending" and retryable: it did not run', budgetAnswer.status === 200 && budgetAnswer.body.status === 'pending'
      && budgetAnswer.body.retryable === true, `${budgetAnswer.status} ${JSON.stringify(budgetAnswer.body).slice(0, 300)}`);
    await agentCard.getByText(/still waiting for approval/).first().waitFor();
    check('The card says it is still waiting and keeps its Approve button', await agentCard.getByRole('button', { name: /^Approve/ }).count() === 1);
    await caption(page, 'It did not run and stays pending, with its rows kept');
    await shot(page, 'budget-import-stays-pending');

    // 5. A new day: the budget is back, and approving again imports both rows once.
    await caption(page, 'A new day: Scout Agent has its daily actions back');
    execFileSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/seed-bulk-failure-evidence.ts', '--reset-budget'], { stdio: 'inherit', env: process.env });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await agentCard.waitFor();
    await caption(page, 'She approves Scout Agent\'s import again');
    const ranAnswer = await approveOnCard(page, fixture.agentActionId);
    check('Approve answers 200, completed, with no error', ranAnswer.status === 200 && ranAnswer.body.status !== 'pending' && ranAnswer.body.status !== 'failed'
      && !ranAnswer.body.error, `${ranAnswer.status} ${JSON.stringify(ranAnswer.body).slice(0, 300)}`);
    await shot(page, 'budget-import-approved');
    await caption(page, `${fixture.appName}: ${agentA.serial} and ${agentB.serial} are there once each`);
    const afterAll = await appSerials(page);
    check(`App: ${first.serial}, ${agentA.serial} and ${agentB.serial} once each; nothing else`,
      afterAll[first.serial] === 1 && afterAll[agentA.serial] === 1 && afterAll[agentB.serial] === 1
        && afterAll[second.serial] === 0 && afterAll[third.serial] === 0, JSON.stringify(afterAll));
    await shot(page, 'app-rows-once');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 735,
    deftyActionId: fixture.deftyActionId,
    agentActionId: fixture.agentActionId,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Bulk-failure evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
