// Browser evidence for the App board (drag-and-drop on the Tasks board's column),
// status rules and Task-side App links. Runs on GitHub Actions only, against a made-up
// workspace (apps/api/test/fixtures/seed-apps-evidence.ts).
//
//   node scripts/apps-browser-evidence.mjs before  the record list as it was before the control-size change
//                                                  (the workflow puts the earlier component in place for it)
//   node scripts/apps-browser-evidence.mjs on    the status-rules switch is on
//   node scripts/apps-browser-evidence.mjs off   the API was restarted with it off
//
// Every screenshot is taken only after the thing it shows has been asserted.
// summary.json lists each check; the process exits non-zero if one fails.
//
// The videos are meant to be watched: the browser runs in slow motion, each
// step is named in a caption bar (hidden while a screenshot is taken), each
// finished step is held on screen, and one journey is one continuous video of
// 30 to 120 seconds. A video outside that range fails the run.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const phase = ['off', 'before'].includes(process.argv[2]) ? process.argv[2] : 'on';
const fixturePath = process.env.DEFT_APPS_FIXTURE_PATH;
const output = process.env.DEFT_APPS_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Synthetic fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const NOTE = 'Status rules may also change owner or date fields.';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
// Desktop video is recorded at three quarters of the viewport, which keeps a two-minute journey well under 10 MB.
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 300;
// A finished step is held on screen before its picture is taken; a new caption gets time to be read.
const HOLD_MS = 4000;
const CAPTION_READ_MS = 2500;
const VIDEO_MIN_SECONDS = 30;
// Links to an App and a record that do not exist.
const MADE_UP_SLUG = 'no-such-app';
const MADE_UP_RECORD_ID = '00000000-0000-4000-8000-000000000000';
const VIDEO_MAX_SECONDS = 120;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, pass, detail) => {
  checks.push({ phase, name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
/** Name the step being shown. The bar is repainted after every navigation by the page's own timer. */
const captionText = new WeakMap();
const applyCaption = (page, text) => page.evaluate((value) => {
  sessionStorage.setItem('evidence-caption', value);
  window.__paintEvidenceCaption?.();
}, text).catch(() => undefined);
const caption = async (page, text) => {
  captionText.set(page, text);
  await applyCaption(page, text);
  // On a loaded page the caption is up now: leave it long enough to read before the step starts.
  if (!page.url().startsWith('about:')) await page.waitForTimeout(CAPTION_READ_MS);
};
/** Hold the finished step on screen, then take the picture without the caption bar. */
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
const releasesHref = (view, extra = '') => `${base}/modules/${fixture.slug}/releases?view=${view}${extra}`;
const recordHref = (key) => `${base}/modules/${fixture.slug}/releases/${fixture.releases[key].id}`;

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });
const openContexts = [];

/** One journey: its own context, so its own short video. */
async function journey(name, options, run) {
  const { viewport = DESKTOP, theme = 'light', phone = false, storageState, video = true } = options;
  const context = await browser.newContext({
    viewport,
    locale: 'en-US',
    timezoneId: 'UTC',
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
    ...(storageState ? { storageState } : {}),
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: phone ? viewport : DESKTOP_VIDEO } } : {}),
  });
  openContexts.push(context);
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage not ready */ } }, theme);
  // The caption bar: outside the app's own markup, never clickable, repainted
  // twice a second so it survives navigation. It waits for the app to finish
  // attaching to the page, so it never disturbs the first render.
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
  const startedAt = Date.now();
  // A caption named before the first page has loaded is applied as soon as it has.
  page.on('domcontentloaded', () => {
    const text = captionText.get(page);
    if (text !== undefined) void applyCaption(page, text);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', async (response) => {
    if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`);
    if (response.status() >= 400) {
      const body = await response.text().catch(() => '[response body unavailable]');
      console.log('HTTP', response.status(), response.request().method(), response.url().split('?')[0], body.slice(0, 200));
    }
  });
  let state;
  try {
    await run(page, context);
    state = await context.storageState();
    if (video) {
      // A short journey holds its last screen until the video is long enough to watch.
      const shortBy = (VIDEO_MIN_SECONDS + 2) * 1000 - (Date.now() - startedAt);
      if (shortBy > 0) await page.waitForTimeout(shortBy);
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      // still_tail_seconds: how long the last screen was held only to reach the minimum length.
      videos.push({ file: `videos/${phase}-${name}.webm`, seconds, still_tail_seconds: Math.max(0, Math.round(shortBy / 100) / 10) });
      check(`Video "${phase}-${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
    }
  } catch (error) {
    console.error(`Journey "${name}" failed:`, error);
    await page.screenshot({ path: path.join(output, `failure-${phase}-${name}.png`), fullPage: true }).catch(() => undefined);
    console.log('URL', page.url());
    console.log((await page.locator('body').innerText().catch(() => '')).slice(-4000));
    throw error;
  } finally {
    const recording = page.video();
    await context.close();
    if (recording) await recording.saveAs(path.join(output, 'videos', `${phase}-${name}.webm`)).catch(() => undefined);
  }
  return state;
}

async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  // The server-rendered form is visible before React attaches its submit handler.
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST'
      && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

/** A request to the API as the signed-in person, from inside the page. */
const api = (page, method, apiPath, body) => page.evaluate(async ({ url, method: verb, payload }) => {
  const response = await fetch(url, {
    method: verb,
    headers: {
      Authorization: `Bearer ${localStorage.getItem('deft-access-token')}`,
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}, { url: `${apiBase}${apiPath}`, method, payload: body });

/** Pointer drag that satisfies the 6px activation distance of the drag sensor. */
async function drag(page, source, target) {
  await source.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error('Drag source or target is not on screen');
  const start = { x: from.x + Math.min(from.width / 2, 40), y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 12, start.y + 12, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.waitForTimeout(400);
  await page.mouse.up();
}

const recordPatch = (page) => page.waitForResponse((response) => response.request().method() === 'PATCH'
  && new URL(response.url()).pathname.startsWith(`/api/modules/${fixture.slug}/records/`));

async function changeStageOnBoard(page, title, stageLabel) {
  await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: `Change stage for ${title}` }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('New stage').selectOption({ label: stageLabel });
  const [response] = await Promise.all([recordPatch(page), dialog.getByRole('button', { name: 'Save change' }).click()]);
  return response;
}

/** What a guest sees in place of an App or a record: the plain state, with no Retry. Returns its text. */
async function guestNoAccessState(page, what) {
  await page.getByRole('status').filter({ hasText: /Apps aren.t available to guests/ }).first().waitFor();
  // One read of the page, so the state, the buttons and the text are from the same moment.
  const seen = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
    return {
      body: (copy.textContent ?? '').replace(/\s+/g, ' '),
      states: [...copy.querySelectorAll('[role="status"]')]
        .map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter((text) => /Apps aren.t available to guests/.test(text)),
      retryButtons: [...copy.querySelectorAll('button')].filter((button) => /retry/i.test(button.textContent ?? '')).length,
    };
  });
  check(`Guest, ${what}: the plain "not available to guests" state, with no Retry and no "could not be loaded"`,
    seen.states.length === 1 && seen.retryButtons === 0 && !seen.body.includes('could not be loaded') && !/not found/i.test(seen.body),
    JSON.stringify({ states: seen.states, retryButtons: seen.retryButtons, body: seen.body.slice(0, 200) }));
  check(`Guest, ${what}: no release is shown`, !Object.values(fixture.releases).some((release) => seen.body.includes(release.name)));
  return seen.states[0];
}

/** The Status rules button and the saved views sit in a folded section of the list page. */
async function openTools(page) {
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
}

async function openStatusRules(page) {
  await openTools(page);
  await page.getByRole('button', { name: 'Status rules' }).click();
  return page.getByRole('dialog');
}

const CONTROL_HEIGHT = 36;
// What the search row measured before the control-size change.
const OLD_CONTROL_HEIGHT = 40;
const oneHeight = (controls, count, height = CONTROL_HEIGHT) => controls.length === count && controls.every((control) => Math.abs(control.height - height) <= 0.5);

/** The visible controls of the record list's search row: the search box, Filter and (on a wide screen) the sort. */
const searchRowControls = (page) => page.evaluate(() => {
  const search = document.querySelector('input[aria-label="Search records"]');
  const row = search.parentElement.parentElement;
  const controls = [search.parentElement, ...row.querySelectorAll('button[aria-expanded]'), ...[...row.querySelectorAll('select')].map((select) => select.closest('label'))];
  return controls.filter((node) => node.getClientRects().length > 0).map((node) => ({
    name: (node.textContent || '').trim().slice(0, 24) || 'search box',
    height: Math.round(node.getBoundingClientRect().height * 10) / 10,
  }));
});

/** The buttons and selects of an open dialog, with what the browser made of them. */
const dialogControls = (dialog) => dialog.locator('button, select').evaluateAll((nodes) => nodes.map((node) => ({
  name: ((node.tagName === 'SELECT' ? node.closest('label')?.firstChild?.textContent : node.textContent) || '').trim().slice(0, 24),
  height: Math.round(node.getBoundingClientRect().height * 10) / 10,
  font: getComputedStyle(node).fontSize,
  scheme: getComputedStyle(node).colorScheme,
  select: node.tagName === 'SELECT',
})));

/** The page's own text, without the caption bar. */
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.textContent ?? '';
});

/** The history line a status rule leaves. The caption bar can say the same words, so it is left out of the search. */
const statusRuleLine = (page) => page.locator('body > :not(#evidence-caption)').getByText('set by a status rule').first();

async function openHistory(page) {
  await page.getByText('Record history and receipts').click();
  await page.waitForTimeout(1500);
}

async function openApprovals(page) {
  await page.goto(`${base}/inbox?tab=approvals`, { waitUntil: 'domcontentloaded' });
  // The agent's proposed record change, waiting for a person.
  await page.getByText('Update record').first().waitFor();
  await page.getByText('Proposed fields').first().waitFor();
  await page.getByRole('button', { name: 'Approve update' }).first().waitFor();
}

async function openTaskAppRecords(page) {
  await page.goto(`${base}/tasks?task=${fixture.taskId}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Prepare release notes').first().waitFor();
  await page.getByRole('button', { name: /References/ }).click();
  await page.waitForTimeout(1500);
}

let failed = null;
try {
  if (phase === 'before') {
    // Two unrecorded pictures of the record list with the earlier component, to set beside the "after" pictures
    // 01-releases-list and 18-phone-list. The heights are checked, so a picture of the new row cannot pass as "before".
    const beforeState = await journey('list-1440', { video: false }, async (page) => {
      await signIn(page, fixture.ownerEmail);
      await page.goto(releasesHref('all'), { waitUntil: 'domcontentloaded' });
      for (const release of Object.values(fixture.releases)) await page.getByText(release.name).first().waitFor();
      const row = await searchRowControls(page);
      check('Before the change: the search box, Filter and the sort were 40px tall', oneHeight(row, 3, OLD_CONTROL_HEIGHT), JSON.stringify(row));
      await shot(page, '00a-before-list-1440');
    });
    await journey('list-390', { viewport: PHONE, phone: true, storageState: beforeState, video: false }, async (page) => {
      await page.goto(releasesHref('all'), { waitUntil: 'domcontentloaded' });
      // On a phone the list's table copy is hidden and comes first in the page; wait for the visible card.
      await page.getByText(fixture.releases.tide.name).filter({ visible: true }).first().waitFor();
      const row = await searchRowControls(page);
      check('Before the change, phone: the search box and Filter were 40px tall', oneHeight(row, 2, OLD_CONTROL_HEIGHT), JSON.stringify(row));
      await shot(page, '00b-before-list-390');
    });
  } else if (phase === 'on') {
    // Pages compile on first visit in the dev server; visit each once, unrecorded,
    // so the recorded journeys are short.
    const ownerState = await journey('warm-up', { video: false }, async (page) => {
      await signIn(page, fixture.ownerEmail);
      for (const url of [releasesHref('all'), releasesHref('board'), recordHref('tide'),
        `${base}/inbox?tab=approvals`, `${base}/tasks?task=${fixture.taskId}`]) {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(4000);
      }
    });

    await journey('owner-board', { storageState: ownerState }, async (page) => {
      await caption(page, 'Owner: the Releases list, eight made-up releases');
      const capabilities = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/modules/capabilities');
      await page.goto(releasesHref('all'), { waitUntil: 'domcontentloaded' });
      const capabilityBody = await (await capabilities).json();
      check('Switch on: GET /api/modules/capabilities reports status_rules_enabled true', capabilityBody.status_rules_enabled === true, JSON.stringify(capabilityBody));
      for (const release of Object.values(fixture.releases)) await page.getByText(release.name).first().waitFor();
      check('The list shows the eight made-up releases', true);
      const tabs = (await page.getByRole('tab').allInnerTexts()).map((text) => text.trim());
      check('The App offers its list and board, and no Calendar tab', tabs.includes('Board') && !tabs.some((text) => /calendar/i.test(text)), JSON.stringify(tabs));
      const searchRow = await searchRowControls(page);
      check('The search box, Filter and the sort are one height, 36px', oneHeight(searchRow, 3), JSON.stringify(searchRow));
      await shot(page, '01-releases-list');

      await caption(page, 'Owner: the board. Its columns are the Tasks board\'s columns');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      await page.locator('section[aria-label="Stage: Planned"]').getByText(fixture.releases.weather.name).first().waitFor();
      const columns = await page.locator('section[aria-label^="Stage: "]').evaluateAll((sections) => sections.map((section) => ({
        label: section.getAttribute('aria-label'),
        width: Math.round(section.getBoundingClientRect().width),
        addButtons: section.querySelectorAll('button[aria-label^="Add task to"]').length,
      })));
      check('Every stage is a column of the shared Tasks width, with no "Add task" button',
        columns.length >= 3 && columns.every((column) => column.width === 280 && column.addButtons === 0), JSON.stringify(columns));
      const plannedCount = await page.locator('section[aria-label="Stage: Planned"] article').count();
      check('The Planned column holds its five releases', plannedCount === 5, String(plannedCount));

      await caption(page, 'Owner: drag a card to another column on the board');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      const planned = page.locator('section[aria-label="Stage: Planned"]');
      const inReview = page.locator('section[aria-label="Stage: In review"]');
      await planned.getByText(fixture.releases.weather.name).first().waitFor();
      await shot(page, '02-board-before-drag');
      const [boardMove] = await Promise.all([recordPatch(page), drag(page, planned.getByText(fixture.releases.weather.name).first(), inReview)]);
      check('Dragging a card to another board column saves the new stage', boardMove.ok(), boardMove.status());
      await inReview.getByText(fixture.releases.weather.name).first().waitFor();
      check('The card is now in the In review column', await planned.getByText(fixture.releases.weather.name).count() === 0);
      const dragged = await api(page, 'GET', `/api/modules/${fixture.slug}/records/${fixture.releases.weather.id}`);
      const draggedData = dragged.body?.record?.data ?? dragged.body?.data ?? {};
      check('The server holds the dragged card\'s new stage', draggedData.stage === 'in_review', JSON.stringify(draggedData));
      await shot(page, '03-board-after-drag');
    });

    await journey('owner-status-rules', { storageState: ownerState }, async (page) => {
      await caption(page, 'Owner: open Status rules (owners and admins only)');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      await page.locator('section[aria-label="Stage: Planned"]').first().waitFor();
      const dialog = await openStatusRules(page);
      await dialog.getByText('No rules yet.').waitFor();
      check('An owner sees the Status rules button and an empty rule list', true);
      const emptyControls = await dialogControls(dialog);
      check('Every button and select in the status rules dialog is 36px tall', oneHeight(emptyControls, 7), JSON.stringify(emptyControls));
      check('The dialog\'s buttons and selects have 12px text', emptyControls.every((control) => control.font === '12px'), JSON.stringify(emptyControls));
      await shot(page, '04-status-rules-empty');

      await caption(page, 'Owner: add a rule. The person list offers full members only: no agent, no guest');
      await dialog.getByLabel('When this field').selectOption({ label: 'Stage' });
      await dialog.getByLabel('becomes').selectOption({ label: 'Shipped' });
      await dialog.getByLabel('do this').selectOption({ label: 'Assign a person' });
      await dialog.getByLabel('in this field').selectOption({ label: 'Release owner' });
      const person = dialog.getByLabel('Person to assign');
      await person.locator('option', { hasText: fixture.assigneeName }).waitFor({ state: 'attached' });
      const offered = (await person.locator('option').allTextContents()).map((text) => text.trim()).filter((text) => text && text !== 'Choose a person');
      check('The person list offers the full members', [fixture.ownerName, fixture.memberName, fixture.assigneeName].every((name) => offered.includes(name)), offered.join(', '));
      check('An agent cannot be picked as the person to assign', !offered.includes(fixture.agentName), offered.join(', '));
      check('A guest cannot be picked as the person to assign', !offered.includes(fixture.guestName), offered.join(', '));
      // For the picture only: show the closed drop-down's options as a list, so the screenshot shows who is offered.
      await person.evaluate((select) => { select.size = select.options.length; });
      await shot(page, '05-rule-form-people-offered-no-agent-no-guest');
      await person.evaluate((select) => { select.size = 0; });
      await person.selectOption({ label: fixture.assigneeName });
      await dialog.getByRole('button', { name: 'Add rule' }).click();
      const assignText = `When Stage becomes Shipped, set Release owner to ${fixture.assigneeName}.`;
      await dialog.getByText(assignText).waitFor();
      check('The owner creates an "assign a person" rule', true, assignText);

      await caption(page, 'Owner: add a second rule that stamps the shipped date');
      await dialog.getByLabel('When this field').selectOption({ label: 'Stage' });
      await dialog.getByLabel('becomes').selectOption({ label: 'Shipped' });
      await dialog.getByLabel('do this').selectOption({ label: 'Set a date to the current day' });
      await dialog.getByLabel('in this field').selectOption({ label: 'Shipped on' });
      await dialog.getByRole('button', { name: 'Add rule' }).click();
      const dateText = 'When Stage becomes Shipped, set Shipped on to the current date.';
      await dialog.getByText(dateText).waitFor();
      check('The owner creates a "set a date" rule', true, dateText);
      await shot(page, '06-status-rules-created');

      // The API refuses an agent or a guest by hand too, with one message for both.
      const members = await api(page, 'GET', '/api/members');
      const list = Array.isArray(members.body) ? members.body : members.body?.members ?? [];
      const agent = list.find((member) => member.name === fixture.agentName);
      check('The members list the form reads does include the agent, so the form left it out on purpose', (agent?.id ?? agent?.user_id) === fixture.agentUserId, JSON.stringify(list.map((member) => member.name)));
      const agentId = fixture.agentUserId;
      const refused = await api(page, 'POST', `/api/modules/${fixture.slug}/status-rules`, {
        collection_key: 'releases', trigger_field_key: 'stage', to_value: 'in_review', action: 'assign_to',
        target_field_key: 'release_owner', assignee_user_id: agentId,
      });
      check('The API refuses a rule that names the agent', refused.status === 400 && /Choose an active workspace member/.test(JSON.stringify(refused.body)), `${refused.status} ${JSON.stringify(refused.body)}`);

      await caption(page, 'Owner: an agent\'s proposed record change. The card says status rules may add to it');
      await openApprovals(page);
      await page.getByText(NOTE).first().waitFor();
      check('The approval card for an agent\'s record change carries the fixed status-rules line', true, NOTE);
      await shot(page, '07-approval-card-fixed-line');

      await caption(page, 'Owner: a task lists its linked App records, each with its status');
      await openTaskAppRecords(page);
      const appRecords = page.locator('section[aria-label="App records"]');
      await appRecords.getByText(fixture.releases.berth.name).waitFor();
      await appRecords.getByText(fixture.releases.pilot.name).waitFor();
      const rowText = await appRecords.innerText();
      check('Each linked App record on the task shows its status', rowText.includes('In review') && rowText.includes('Shipped'), rowText.replace(/\s+/g, ' '));
      await shot(page, '08-task-app-records-with-status');

      await caption(page, 'Owner: a link to an App that does not exist still says so, with Retry');
      await page.goto(`${base}/modules/${MADE_UP_SLUG}/releases`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Retry' }).waitFor();
      const missingBody = await pageText(page);
      check('Someone who is not a guest keeps the ordinary error with Retry for an App that does not exist',
        missingBody.includes('Apps could not be loaded') && !/available to guests/.test(missingBody), missingBody.slice(0, 300).replace(/\s+/g, ' '));
      await shot(page, '09-owner-missing-app-keeps-retry');
    });

    await journey('member-fires-rule', {}, async (page) => {
      await signIn(page, fixture.memberEmail);
      await caption(page, 'Member: no Status rules button, and the API refuses to list the rules');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      await page.locator('section[aria-label="Stage: Planned"]').getByText(fixture.releases.tide.name).first().waitFor();
      await openTools(page);
      check('A plain member does not get the Status rules button', await page.getByRole('button', { name: 'Status rules' }).count() === 0);
      const listed = await api(page, 'GET', `/api/modules/${fixture.slug}/status-rules`);
      check('The API refuses to list the rules for a plain member', listed.status === 403 && !JSON.stringify(listed.body).includes(fixture.assigneeName), `${listed.status} ${JSON.stringify(listed.body)}`);
      await shot(page, '10-member-no-status-rules-button');

      await caption(page, 'Member: move "Berth booking form" to Shipped. This fires both rules');
      const response = await changeStageOnBoard(page, fixture.releases.berth.name, 'Shipped');
      check('The member moves a release to Shipped', response.ok(), response.status());
      await page.locator('section[aria-label="Stage: Shipped"]').getByText(fixture.releases.berth.name).first().waitFor();
      await shot(page, '11-member-moved-release-to-shipped');

      await caption(page, 'Member: the release now has its owner and shipped date, set by the rules');
      await page.goto(recordHref('berth'), { waitUntil: 'domcontentloaded' });
      await page.getByText(fixture.assigneeName).first().waitFor();
      const record = await api(page, 'GET', `/api/modules/${fixture.slug}/records/${fixture.releases.berth.id}`);
      const data = record.body?.record?.data ?? record.body?.data ?? {};
      const today = new Date().toISOString().slice(0, 10);
      check('The rule set the release owner to the named person', data.release_owner === fixture.assigneeId, JSON.stringify(data));
      check('The rule stamped the shipped date with the workspace\'s current day', data.shipped_on === today, `${data.shipped_on} vs ${today}`);
      await shot(page, '12-record-after-rule');
      await caption(page, 'Member: the record history says the fields were set by a status rule');
      await openHistory(page);
      await statusRuleLine(page).waitFor();
      const historyLine = await statusRuleLine(page).innerText();
      check('The record history says which fields were set by a status rule', /Release owner/.test(historyLine) && /Shipped on/.test(historyLine), historyLine);
      await shot(page, '13-record-history-set-by-a-status-rule');
    });

    await journey('guest-sees-nothing', {}, async (page) => {
      await signIn(page, fixture.guestEmail);
      await caption(page, 'Guest: can open the task, but sees no App records on it');
      await openTaskAppRecords(page);
      const body = await page.locator('body').innerText();
      check('A guest who can open the task sees no App records section', await page.locator('section[aria-label="App records"]').count() === 0);
      check('The guest sees neither linked release\'s title on the task', !body.includes(fixture.releases.berth.name) && !body.includes(fixture.releases.pilot.name));
      const links = await api(page, 'GET', `/api/tasks/${fixture.taskId}/module-records`);
      check('The API gives the guest no linked App record, title or count', links.status >= 400 && !JSON.stringify(links.body).includes(fixture.releases.berth.name), `${links.status} ${JSON.stringify(links.body)}`);
      await shot(page, '14-guest-task-without-app-records');
      const app = await api(page, 'GET', `/api/modules/${fixture.slug}/status-rules`);
      check('The API refuses to list the rules for a guest', (app.status === 403 || app.status === 404) && !JSON.stringify(app.body).includes(fixture.assigneeName), `${app.status} ${JSON.stringify(app.body)}`);
      await caption(page, 'Guest: cannot open the App at all');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      const appState = await guestNoAccessState(page, 'the App');
      await shot(page, '15-guest-app-refused');
      await caption(page, 'Guest: a direct link to one release gets the same answer');
      await page.goto(recordHref('berth'), { waitUntil: 'domcontentloaded' });
      const recordState = await guestNoAccessState(page, 'a link to a real release');
      const direct = await api(page, 'GET', `/api/modules/${fixture.slug}/records/${fixture.releases.berth.id}`);
      check('The API refuses the guest the release itself', direct.status === 403 && direct.body?.code === 'MODULE_ACCESS_DENIED' && !JSON.stringify(direct.body).includes(fixture.releases.berth.name), `${direct.status} ${JSON.stringify(direct.body)}`);
      await shot(page, '16-guest-record-link-refused');
      await caption(page, 'Guest: links to an App and a release that do not exist get the same answer too');
      await page.goto(`${base}/modules/${MADE_UP_SLUG}/releases`, { waitUntil: 'domcontentloaded' });
      const madeUpAppState = await guestNoAccessState(page, 'a made-up App link');
      await page.goto(`${base}/modules/${MADE_UP_SLUG}/releases/${MADE_UP_RECORD_ID}`, { waitUntil: 'domcontentloaded' });
      const madeUpAppRecordState = await guestNoAccessState(page, 'a made-up release in a made-up App');
      await page.goto(`${base}/modules/${fixture.slug}/releases/${MADE_UP_RECORD_ID}`, { waitUntil: 'domcontentloaded' });
      const madeUpRecordState = await guestNoAccessState(page, 'a made-up release in the real App');
      const missing = await api(page, 'GET', `/api/modules/${MADE_UP_SLUG}`);
      check('The page shows that same state where the API answers 404 for the made-up App', missing.status === 404 && missing.body?.code === 'MODULE_NOT_FOUND', `${missing.status} ${JSON.stringify(missing.body)}`);
      check('A guest sees one identical state for real and made-up Apps and releases',
        new Set([appState, recordState, madeUpAppState, madeUpAppRecordState, madeUpRecordState]).size === 1,
        JSON.stringify([appState, recordState, madeUpAppState, madeUpAppRecordState, madeUpRecordState]));
      await shot(page, '17-guest-made-up-links-same-state');
    });

    await journey('phone', { viewport: PHONE, phone: true, storageState: ownerState }, async (page) => {
      await caption(page, 'Phone: the Releases list. The name is shown whole above the buttons');
      await page.goto(releasesHref('all'), { waitUntil: 'domcontentloaded' });
      // On a phone the list's table copy is hidden and comes first in the page; wait for the visible card.
      await page.getByText(fixture.releases.tide.name).filter({ visible: true }).first().waitFor();
      check('Phone: the list shows the releases', await page.getByText(fixture.releases.pilot.name).filter({ visible: true }).count() > 0);
      check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      const names = await page.locator('h1').evaluateAll((headings) => headings
        .filter((heading) => heading.textContent?.trim() === 'Releases')
        .map((heading) => ({ whole: heading.scrollWidth <= heading.clientWidth, width: heading.clientWidth })));
      check('Phone: the name "Releases" is shown whole, not cut short by the header buttons', names.length > 0 && names.every((name) => name.whole && name.width > 0), JSON.stringify(names));
      const phoneSearchRow = await searchRowControls(page);
      check('Phone: the search box and Filter are one height, 36px', oneHeight(phoneSearchRow, 2), JSON.stringify(phoneSearchRow));
      await shot(page, '18-phone-list');
      await caption(page, 'Phone: the status rules dialog');
      const dialog = await openStatusRules(page);
      await dialog.getByText(`When Stage becomes Shipped, set Release owner to ${fixture.assigneeName}.`).waitFor();
      const bounds = await dialog.boundingBox();
      check('Phone: the status rules dialog fits the screen width', Boolean(bounds) && bounds.x >= 0 && bounds.x + bounds.width <= PHONE.width + 1, JSON.stringify(bounds));
      const phoneControls = await dialogControls(dialog);
      check('Phone: every button and select in the dialog is still 36px tall', phoneControls.length >= 9 && phoneControls.every((control) => Math.abs(control.height - CONTROL_HEIGHT) <= 0.5), JSON.stringify(phoneControls));
      check('Phone: a select has 16px text (so iOS does not zoom) and a button 12px', phoneControls.every((control) => control.font === (control.select ? '16px' : '12px')), JSON.stringify(phoneControls));
      await shot(page, '19-phone-status-rules');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await caption(page, 'Phone: a task with its linked App records');
      await openTaskAppRecords(page);
      await page.locator('section[aria-label="App records"]').getByText(fixture.releases.pilot.name).waitFor();
      check('Phone: the task shows its linked App records with status', true);
      await shot(page, '20-phone-task-app-records');
      await caption(page, 'Phone: the board. Each card has a "Change stage" button for touch');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      await page.locator('section[aria-label="Stage: Planned"]').getByText(fixture.releases.tide.name).first().waitFor();
      check('Phone: each board card has a "Change stage" button, the touch path beside dragging',
        await page.getByRole('button', { name: `Change stage for ${fixture.releases.tide.name}` }).count() === 1);
      await shot(page, '21-phone-board');
      await caption(page, 'Phone: tap "Change stage" on a card and pick the new stage');
      const cardName = fixture.releases.manifest.name;
      await page.getByRole('button', { name: `Change stage for ${cardName}` }).tap();
      const stageDialog = page.getByRole('dialog');
      await stageDialog.getByLabel('New stage').selectOption({ label: 'In review' });
      check('Phone: the "Change stage" dialog opens from a tap and takes the new stage', await stageDialog.getByLabel('New stage').inputValue() === 'in_review');
      await shot(page, '22-phone-change-stage-dialog');
      await caption(page, 'Phone: save. The card moves to the In review column');
      const [phoneMove] = await Promise.all([recordPatch(page), stageDialog.getByRole('button', { name: 'Save change' }).tap()]);
      check('Phone: the stage change is saved', phoneMove.ok(), phoneMove.status());
      const movedCard = page.locator('section[aria-label="Stage: In review"]').getByText(cardName).first();
      await movedCard.waitFor();
      check('Phone: the card left the Planned column', await page.locator('section[aria-label="Stage: Planned"]').getByText(cardName).count() === 0);
      const moved = await api(page, 'GET', `/api/modules/${fixture.slug}/records/${fixture.releases.manifest.id}`);
      const movedData = moved.body?.record?.data ?? moved.body?.data ?? {};
      check('Phone: the server holds the new stage', movedData.stage === 'in_review', JSON.stringify(movedData));
      await movedCard.scrollIntoViewIfNeeded();
      await shot(page, '23-phone-board-after-change-stage');
    });

    await journey('dark', { theme: 'dark', storageState: ownerState }, async (page) => {
      await caption(page, 'Dark mode: the board');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      await page.locator('section[aria-label="Stage: Shipped"]').getByText(fixture.releases.berth.name).first().waitFor();
      check('Dark mode: the page is in the dark theme', await page.evaluate(() => document.documentElement.classList.contains('dark')));
      await shot(page, '24-dark-board');
      await caption(page, 'Dark mode: the status rules dialog');
      await openStatusRules(page);
      await page.getByRole('dialog').getByText('Add a rule').waitFor();
      const darkControls = await dialogControls(page.getByRole('dialog'));
      check('Dark mode: the dialog\'s selects are drawn for the dark theme', darkControls.some((control) => control.select) && darkControls.filter((control) => control.select).every((control) => control.scheme === 'dark'), JSON.stringify(darkControls));
      await shot(page, '25-dark-status-rules');
      await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
      await caption(page, 'Dark mode: a task with its linked App records');
      await openTaskAppRecords(page);
      await page.locator('section[aria-label="App records"]').getByText(fixture.releases.pilot.name).waitFor();
      check('Dark mode: the task shows its linked App records', true);
      await shot(page, '26-dark-task-app-records');
      await caption(page, 'Dark mode: a release and its history');
      await page.goto(recordHref('berth'), { waitUntil: 'domcontentloaded' });
      await page.getByText(fixture.assigneeName).first().waitFor();
      await openHistory(page);
      await statusRuleLine(page).waitFor();
      check('Dark mode: the record history shows the status-rule line', true);
      await shot(page, '27-dark-record-history');
    });
  } else {
    const ownerState = await journey('switch-off-owner', {}, async (page) => {
      await signIn(page, fixture.ownerEmail);
      await caption(page, 'Switch OFF. Owner: the list has no Status rules button');
      const capabilities = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/modules/capabilities');
      await page.goto(releasesHref('all'), { waitUntil: 'domcontentloaded' });
      const capabilityBody = await (await capabilities).json();
      check('Switch off: GET /api/modules/capabilities reports status_rules_enabled false', capabilityBody.status_rules_enabled === false, JSON.stringify(capabilityBody));
      await page.getByText(fixture.releases.tide.name).first().waitFor();
      await openTools(page);
      check('Switch off: the owner gets no Status rules button', await page.getByRole('button', { name: 'Status rules' }).count() === 0);
      const routes = await api(page, 'GET', `/api/modules/${fixture.slug}/status-rules`);
      check('Switch off: the rule routes answer 404', routes.status === 404, `${routes.status} ${JSON.stringify(routes.body)}`);
      await shot(page, '28-switch-off-list-no-status-rules-button');
      await caption(page, 'Switch OFF. Owner: no Status rules button on the board either, and dragging still works');
      await page.goto(releasesHref('board'), { waitUntil: 'domcontentloaded' });
      const offPlanned = page.locator('section[aria-label="Stage: Planned"]');
      const offInReview = page.locator('section[aria-label="Stage: In review"]');
      await offPlanned.getByText(fixture.releases.tide.name).first().waitFor();
      await openTools(page);
      check('Switch off: no Status rules button on the board either', await page.getByRole('button', { name: 'Status rules' }).count() === 0);
      const [offMove] = await Promise.all([recordPatch(page), drag(page, offPlanned.getByText(fixture.releases.tide.name).first(), offInReview)]);
      check('Switch off: dragging a card still saves the new stage (drag has no switch)', offMove.ok(), offMove.status());
      await offInReview.getByText(fixture.releases.tide.name).first().waitFor();
      await shot(page, '29-switch-off-board-drag-still-works');

      await caption(page, 'Switch OFF. Owner: the approval card has no status-rules line');
      await openApprovals(page);
      const cardText = await page.locator('body').innerText();
      check('Switch off: the approval card has no status-rules line', !cardText.includes(NOTE));
      await shot(page, '30-switch-off-approval-card-without-line');
    });

    await journey('switch-off-member', {}, async (page) => {
      await signIn(page, fixture.memberEmail);
      await caption(page, 'Switch OFF. Member: a task still lists its linked App records with status');
      await openTaskAppRecords(page);
      const offAppRecords = page.locator('section[aria-label="App records"]');
      await offAppRecords.getByText(fixture.releases.pilot.name).waitFor();
      const offRowText = await offAppRecords.innerText();
      check('Switch off: the task still shows each linked App record with its status (no switch)', offRowText.includes('Shipped'), offRowText.replace(/\s+/g, ' '));
      await shot(page, '31-switch-off-member-task-app-records');
      await caption(page, 'Switch OFF. Member: move a release to Shipped. The stored rules do not run');
      const response = await changeStageOnBoard(page, fixture.releases.map.name, 'Shipped');
      check('Switch off: a member can still move a release to Shipped', response.ok(), response.status());
      await page.locator('section[aria-label="Stage: Shipped"]').getByText(fixture.releases.map.name).first().waitFor();
      const record = await api(page, 'GET', `/api/modules/${fixture.slug}/records/${fixture.releases.map.id}`);
      const data = record.body?.record?.data ?? record.body?.data ?? {};
      check('Switch off: the stored rules are not applied (no owner, no shipped date)', data.stage === 'shipped' && data.release_owner === undefined && data.shipped_on === undefined, JSON.stringify(data));
      await shot(page, '32-switch-off-member-moved-release-to-shipped');
      await caption(page, 'Switch OFF. Member: the release has no owner and no shipped date, and its history names no rule');
      await page.goto(recordHref('map'), { waitUntil: 'domcontentloaded' });
      await page.getByText(fixture.releases.map.name).first().waitFor();
      await openHistory(page);
      const historyText = await pageText(page);
      check('Switch off: the record history is shown', historyText.includes('Record history and receipts'));
      check('Switch off: the record history has no "set by a status rule" line', !historyText.includes('set by a status rule'));
      await shot(page, '33-switch-off-record-rule-not-applied');
    });
    void ownerState;
  }
  check('No page error and no 5xx response during the journeys', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  for (const context of openContexts) await context.close().catch(() => undefined);
  await browser.close();
  const summaryPath = path.join(output, 'summary.json');
  const previous = await readFile(summaryPath, 'utf8').then((text) => JSON.parse(text)).catch(() => ({ phases: {}, checks: [], screenshots: [], videos: [] }));
  const allChecks = [...previous.checks.filter((entry) => entry.phase !== phase), ...checks];
  const phases = { ...previous.phases, [phase]: { completed: failed === null, errors, failure: failed ? String(failed.message ?? failed) : null } };
  await writeFile(summaryPath, JSON.stringify({
    passed: allChecks.every((entry) => entry.pass) && Object.values(phases).every((entry) => entry.completed),
    switch: 'DEFT_APP_STATUS_RULES_ENABLED',
    phases,
    total: allChecks.length,
    failed: allChecks.filter((entry) => !entry.pass).length,
    screenshots: [...new Set([...previous.screenshots, ...screenshots])].sort(),
    videos: [...(previous.videos ?? []).filter((entry) => !entry.file.startsWith(`videos/${phase}-`)), ...videos],
    checks: allChecks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Evidence phase "${phase}" passed: ${checks.length} checks, ${screenshots.length} screenshots.`);
