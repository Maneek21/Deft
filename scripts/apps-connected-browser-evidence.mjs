// Browser evidence for the owner's question (8 Dec 2026): how a new App
// connects to the rest of Deft. Runs on GitHub Actions only, against a
// made-up workspace (apps/api/test/fixtures/seed-apps-connected-evidence.ts).
//
//   1. owner-adds-an-app (video): Tomas Reyes, an owner, uploads the Site
//      inspections App in Settings > Apps, adds an inspection, finds it with
//      Ctrl K, links it to task SITE-1 from the record, and SITE-1 shows it.
//   2. agents-and-assistants (video): the new App starts at No access, so
//      Defty and the agent Scout see nothing; at "Read and write" both see it.
//      Tomas's own assistant (his personal MCP token) saves one inspection
//      directly; its 2-row import waits in his Inbox until he approves it.
//      A guest's own assistant is refused.
//   3. guest (no video): the guest sees no Apps in the web app.
//   4. new-version (video): Tomas uploads v1.1.0, which adds a Risk field;
//      every record is kept, Defty, Scout and his assistant see v1.1.0, and
//      he attaches the assistant's inspection from task SITE-1.
//
// No AI model runs: Defty's App list is read in Deft the way its App tools
// read it, and the agent and the assistant call MCP from this script. The
// MCP calls are shown on a local panel page; tokens are never shown.
// Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_APPS_CONNECTED_FIXTURE_PATH;
const output = process.env.DEFT_APPS_CONNECTED_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const APP_FILE = path.resolve('scripts/evidence/site-inspections.json');
const APP_FILE_V11 = path.resolve('scripts/evidence/site-inspections-1.1.0.json');
const DESKTOP = { width: 1440, height: 960 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 200;
const HOLD_MS = 3000;
const CAPTION_READ_MS = 2200;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 120;
const { app } = fixture;
const WEB_RECORD = 'North yard fire exits';
const DIRECT_RECORD = 'South gate fencing';
const IMPORT_ROWS = ['East wall render', 'Crane pad survey'];
const V11_RECORD = 'Roof anchor check';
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

// ---------- MCP over JSON-RPC, as an outside assistant or agent sends it ----------
const WHO = {
  owner: `${fixture.owner.name}'s own assistant (personal token)`,
  guest: `${fixture.guest.name}'s own assistant (personal token, guest)`,
  agent: `${fixture.agentName} (agent employee token)`,
};
let mcpLog = [];
let rpcId = 0;
async function callTool(who, name, args, shown) {
  rpcId += 1;
  const response = await fetch(`${apiBase}/api/mcp/v1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fixture.tokens[who]}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json().catch(() => null);
  const result = body?.result;
  const text = result?.content?.map((part) => part.text ?? '').join('\n') ?? body?.error?.message ?? '';
  let payload = null;
  // A result can carry more than one part (a module read adds its sources); the first is the answer.
  try { payload = JSON.parse(result?.content?.[0]?.text ?? ''); } catch { /* plain text */ }
  const isError = Boolean(body?.error) || result?.isError === true;
  mcpLog.push({ who: WHO[who], name, shown: shown ?? args, status: response.status, isError, text: text.slice(0, 600) });
  return { status: response.status, isError, text, payload };
}
/** Defty's App list, read in Deft the way its App tools read it (no AI model). */
function deftyApps() {
  const out = execFileSync('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/seed-apps-connected-evidence.ts', '--defty-apps'], { env: process.env, encoding: 'utf8' });
  const line = out.split('\n').find((entry) => entry.startsWith('DEFTY_APPS '));
  if (!line) throw new Error(`No Defty App list in: ${out.slice(-400)}`);
  const apps = JSON.parse(line.slice('DEFTY_APPS '.length));
  mcpLog.push({ who: 'Defty (built in; its App list, as its App tools read it)', name: 'module_list', shown: {}, status: 200, isError: false,
    text: JSON.stringify({ modules: apps }) });
  return apps;
}
const listed = (payload) => (payload?.modules ?? []).find((entry) => entry.slug === app.slug) ?? null;

// ---------- The panel page that shows the MCP calls ----------
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
let panelTitle = 'MCP calls';
function panelHtml() {
  const entries = mcpLog.map((entry) => `
    <section class="call ${entry.isError ? 'refused' : 'ok'}">
      <div class="who">${escapeHtml(entry.who)}</div>
      <div class="req">→ tools/call <b>${escapeHtml(entry.name)}</b></div>
      <pre>${escapeHtml(JSON.stringify(entry.shown, null, 2))}</pre>
      <div class="res">← HTTP ${entry.status}${entry.isError ? ' · <b>refused</b>' : ''}</div>
      <pre>${escapeHtml(entry.text)}</pre>
    </section>`).join('');
  return `<!doctype html><html data-deft-browser-features=""><head><meta charset="utf-8"><title>MCP calls</title><style>
    body{margin:0;background:#0f172a;color:#e2e8f0;font:14px/1.45 ui-monospace,Menlo,Consolas,monospace;padding:28px 36px 80px}
    h1{font:600 20px/1.3 system-ui,sans-serif;margin:0 0 4px} p.sub{font:14px system-ui,sans-serif;color:#94a3b8;margin:0 0 20px}
    .call{border:1px solid #334155;border-radius:10px;padding:12px 16px;margin:0 0 14px;background:#111c33}
    .call.refused{border-color:#f87171} .call.ok .res{color:#86efac} .call.refused .res{color:#fca5a5}
    .who{font:600 13px system-ui,sans-serif;color:#fbbf24} .req{color:#93c5fd}
    pre{margin:6px 0 8px;white-space:pre-wrap;word-break:break-word;color:#cbd5e1;font-size:13px}
  </style></head><body><h1>${escapeHtml(panelTitle)}</h1>
  <p class="sub">POST ${escapeHtml(apiBase)}/api/mcp/v1 · JSON-RPC 2.0 · Authorization: Bearer deft_mcp_•••• (tokens are never shown)</p>
  ${entries}</body></html>`;
}
async function showPanel(page, title) {
  panelTitle = title;
  await page.goto(`${base}/__evidence/mcp?step=${rpcId}-${mcpLog.length}`, { waitUntil: 'domcontentloaded' });
  await page.locator('h1').waitFor();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}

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

async function signIn(page, person) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

const appHref = `${base}/modules/${app.slug}/${app.collectionKey}`;
const taskHref = `${base}/tasks?project=${encodeURIComponent(fixture.projectId)}&task=${fixture.task.identifier}`;
let webRecordHref = null;

/** Choose an App file through the page's own button and its file chooser. */
async function chooseAppFile(page, button, file) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
  await chooser.setFiles(file);
}
/** The task's App records section, on its References tab. */
async function taskAppRecords(page) {
  await page.goto(taskHref, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^References/ }).first().click();
  const section = page.locator('section[aria-label="App records"]').first();
  await section.waitFor();
  await section.scrollIntoViewIfNeeded();
  return section;
}
/** How many times each title shows on the App's page. */
async function appTitles(page, titles) {
  await page.goto(appHref, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: app.collectionName }).first().waitFor();
  await page.waitForTimeout(1500);
  const shown = {};
  for (const title of titles) {
    shown[title] = await page.locator('body > :not(#evidence-caption)').getByText(title, { exact: true }).filter({ visible: true }).count();
  }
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
  await context.route(`${base}/__evidence/mcp**`, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: panelHtml() }));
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
let moduleInfo = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, fixture.owner);
    for (const url of [`${base}/settings/apps`, `${base}/inbox`, `${base}/tasks?project=${encodeURIComponent(fixture.projectId)}`, `${base}/modules`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
    }
  });

  // 1. The owner adds the App and connects a record to a task.
  await journey('owner-adds-an-app', {}, async (page) => {
    await caption(page, `${fixture.owner.name}, a workspace owner, signs in`);
    await signIn(page, fixture.owner);

    await caption(page, `Settings → Apps: he uploads the ${app.name} App file`);
    await page.goto(`${base}/settings/apps`, { waitUntil: 'domcontentloaded' });
    const upload = page.locator('#apps-upload-button');
    await upload.waitFor();
    await page.waitForFunction(() => !document.querySelector('#apps-upload-button')?.hasAttribute('disabled'));
    await chooseAppFile(page, upload, APP_FILE);
    const review = page.locator('#app-upload-review-title');
    await review.waitFor();
    check('Upload: the review names the App and its version', /Site inspections v1\.0\.0/.test(await textOf(review)), await textOf(review));
    const noAgents = page.getByRole('radio', { name: 'No', exact: true });
    check('Upload: Defty may not read the records unless he says so ("No" is chosen)', await noAgents.isChecked());
    await shot(page, 'upload-review');

    await page.getByRole('button', { name: `Install ${app.name}` }).click();
    await page.getByText(`${app.name} is installed.`).first().waitFor();
    check(`Upload: "${app.name} is installed."`, (await pageText(page)).includes(`${app.name} is installed.`));
    await shot(page, 'app-installed');

    await caption(page, `In the App he adds an inspection, "${WEB_RECORD}"`);
    await page.goto(appHref, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^New inspection$/ }).first().click();
    await page.locator('#module-field-title').fill(WEB_RECORD);
    await page.locator('button[type=submit][form="module-record-form"]').click();
    await page.getByText('Inspection created.').first().waitFor();
    check(`App: "${WEB_RECORD}" is created`, (await pageText(page)).includes(WEB_RECORD));
    await shot(page, 'record-created');

    await caption(page, 'Ctrl K finds the new inspection by its title');
    // The palette listens for key "k" with Ctrl; Playwright's "Control+K" would send a capital K.
  await page.keyboard.press('Control+k');
    const search = page.locator('input[placeholder="Search anything..."]');
    await search.waitFor();
    await search.fill('fire exits');
    const hit = page.locator('button').filter({ hasText: WEB_RECORD }).filter({ hasText: `${app.name} · ${app.collectionName}` }).first();
    await hit.waitFor();
    check(`Ctrl K: "${WEB_RECORD}" is found under ${app.name} · ${app.collectionName}`, true);
    await shot(page, 'search-finds-record');
    await hit.click();
    await page.waitForURL((url) => url.pathname.startsWith(`/modules/${app.slug}/${app.collectionKey}/`));
    webRecordHref = page.url();

    await caption(page, `From the inspection, he links the existing task ${fixture.task.identifier}`);
    const linked = page.locator('section[aria-label="Linked tasks"]').first();
    await linked.waitFor();
    await linked.getByRole('button', { name: /Link task/ }).first().click();
    await page.getByLabel('Search existing tasks').fill('scaffold');
    await page.locator('button').filter({ hasText: fixture.task.title }).filter({ hasText: 'Link task' }).first().click();
    await page.getByText('Task linked.', { exact: false }).first().waitFor();
    await linked.getByText(fixture.task.title).first().waitFor();
    check(`Record: Linked tasks lists ${fixture.task.identifier} "${fixture.task.title}"`, (await textOf(linked)).includes(fixture.task.title), await textOf(linked));
    await shot(page, 'record-links-task');

    await caption(page, `${fixture.task.identifier} shows the inspection under App records`);
    const records = await taskAppRecords(page);
    await records.getByText(WEB_RECORD, { exact: true }).waitFor();
    check(`Task ${fixture.task.identifier}: App records lists "${WEB_RECORD}" (${app.name})`, (await textOf(records)).includes(app.name), await textOf(records));
    await shot(page, 'task-shows-record');
  });

  // 2. Defty, an agent and the owner's own assistant.
  await journey('agents-and-assistants', {}, async (page) => {
    await caption(page, `A new App starts at No access: Defty and the agent ${fixture.agentName} cannot see it`);
    await signIn(page, fixture.owner);
    mcpLog = [];
    const agentBefore = await callTool('agent', 'module_list', {});
    const deftyBefore = deftyApps();
    check(`No access: ${fixture.agentName}'s module_list leaves ${app.name} out`, !agentBefore.isError && listed(agentBefore.payload) === null, agentBefore.text.slice(0, 300));
    check(`No access: Defty's App list leaves ${app.name} out`, !deftyBefore.some((entry) => entry.slug === app.slug), JSON.stringify(deftyBefore));
    await showPanel(page, `1. ${app.name} is at No access`);
    await shot(page, 'agents-no-access');

    await caption(page, `Settings → Apps: he lets Defty and agents read and change ${app.name}`);
    await page.goto(`${base}/settings/apps`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel(`What Defty and agents can do in ${app.name}`).selectOption('write');
    await page.getByText(`can now read and change ${app.name} records`, { exact: false }).first().waitFor();
    check('Settings: "Defty and agents can now read and change … records. Their changes still wait for approval."',
      /Their changes still wait for approval/.test(await pageText(page)));
    await shot(page, 'agent-access-read-write');

    mcpLog = [];
    const agentAfter = await callTool('agent', 'module_list', {});
    const deftyAfter = deftyApps();
    check(`Read and write: ${fixture.agentName}'s module_list includes ${app.name}`, listed(agentAfter.payload) !== null, agentAfter.text.slice(0, 300));
    check(`Read and write: Defty's App list includes ${app.name}`, deftyAfter.some((entry) => entry.slug === app.slug), JSON.stringify(deftyAfter));
    await caption(page, `Now Defty and ${fixture.agentName} both see ${app.name}`);
    await showPanel(page, `2. ${app.name} is at Read and write`);
    await shot(page, 'agents-see-app');

    await caption(page, `${fixture.owner.name}'s own assistant (his personal MCP token) saves one inspection: it goes straight in`);
    mcpLog = [];
    const own = await callTool('owner', 'module_list', {});
    moduleInfo = listed(own.payload);
    check(`His assistant's module_list includes ${app.name}`, moduleInfo !== null, own.text.slice(0, 300));
    const direct = await callTool('owner', 'module_record_create', {
      module_id: moduleInfo.module_id, collection_key: app.collectionKey, data: { title: DIRECT_RECORD, status: 'scheduled' },
      expected_manifest_digest: moduleInfo.manifest_digest, idempotency_key: 'evidence-direct-1',
    });
    check(`One record over MCP is saved directly: "${DIRECT_RECORD}"`, !direct.isError && typeof direct.payload?.resource_id === 'string', direct.text.slice(0, 300));
    await caption(page, 'A 2-row import from the same assistant waits for his approval in Deft');
    const bulk = await callTool('owner', 'module_record_bulk_create', {
      module_id: moduleInfo.module_id, collection_key: app.collectionKey, expected_manifest_digest: moduleInfo.manifest_digest,
      rows: IMPORT_ROWS.map((title) => ({ data: { title, status: 'scheduled' } })), idempotency_key: 'evidence-import-1',
    });
    check('The 2-row import answers pending_approval and creates nothing yet', !bulk.isError && bulk.payload?.status === 'pending_approval' && typeof bulk.payload?.action_id === 'string', bulk.text.slice(0, 300));
    const guestTry = await callTool('guest', 'module_list', {});
    check(`A guest's own assistant is refused: "Guests cannot access workspace apps"`, guestTry.isError && /Guests cannot access workspace apps/.test(guestTry.text), guestTry.text.slice(0, 300));
    await showPanel(page, '3. Personal assistants over MCP');
    await shot(page, 'assistants-over-mcp');

    await caption(page, 'His Inbox: the import waits under Needs you. He approves it');
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`#approval-${bulk.payload.action_id}`);
    await card.waitFor();
    await card.scrollIntoViewIfNeeded();
    check(`Inbox: "Import 2 ${app.collectionName} records" waits for him`, (await textOf(card)).includes(`Import 2 ${app.collectionName} records`), await textOf(card));
    await shot(page, 'inbox-import-waits');
    const [approved] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/agent/actions/${bulk.payload.action_id}/approve`),
      card.getByRole('button', { name: /^Approve import/ }).click(),
    ]);
    check('Approve answers 200', approved.status() === 200, approved.status());
    await card.waitFor({ state: 'detached' });

    await caption(page, `${app.name} now holds all four inspections, each once`);
    const shown = await appTitles(page, [WEB_RECORD, DIRECT_RECORD, ...IMPORT_ROWS]);
    check('App: every inspection shows once', Object.values(shown).every((count) => count === 1), JSON.stringify(shown));
    await shot(page, 'app-has-all-records');
  });

  // 3. A guest sees no Apps (unrecorded).
  await journey('guest', { video: false }, async (page) => {
    await signIn(page, fixture.guest);
    await page.goto(appHref, { waitUntil: 'domcontentloaded' });
    await page.getByText('Guests cannot access workspace apps').first().waitFor();
    check(`Guest: ${app.name} answers "Guests cannot access workspace apps", with no New button`,
      await page.getByRole('button', { name: /^New inspection$/ }).count() === 0);
    await shot(page, 'guest-app-refused');
    await page.goto(`${base}/settings/apps`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Apps aren’t available to guests').first().waitFor();
    check('Guest: Settings → Apps says "Apps aren’t available to guests"', true);
    await shot(page, 'guest-settings-apps');
  });

  // 4. A new version adds a field and keeps every record.
  await journey('new-version', {}, async (page) => {
    await caption(page, `${fixture.owner.name} uploads ${app.name} v1.1.0, which adds a Risk field`);
    await signIn(page, fixture.owner);
    await page.goto(`${base}/settings/apps`, { waitUntil: 'domcontentloaded' });
    const again = page.getByRole('button', { name: `Upload a new version of ${app.name}` });
    await again.waitFor();
    await chooseAppFile(page, again, APP_FILE_V11);
    await page.getByText('v1.0.0 → v1.1.0').first().waitFor();
    check('Update: the review shows v1.0.0 → v1.1.0', true);
    await shot(page, 'update-review');
    await page.getByRole('button', { name: 'Update to v1.1.0' }).click();
    await page.getByText(`${app.name} is updated to v1.1.0. Every record was kept.`).first().waitFor();
    check(`Update: "${app.name} is updated to v1.1.0. Every record was kept."`, true);

    const kept = await appTitles(page, [WEB_RECORD, DIRECT_RECORD, ...IMPORT_ROWS]);
    check('App: all four inspections are still there', Object.values(kept).every((count) => count === 1), JSON.stringify(kept));
    await page.getByRole('button', { name: /^New inspection$/ }).first().click();
    const more = page.getByRole('button', { name: /More details/ });
    if (await more.count()) await more.first().click();
    await page.locator('#module-field-risk').waitFor();
    await page.locator('#module-field-risk').scrollIntoViewIfNeeded();
    check('App: a new inspection has the Risk field', true);
    await caption(page, 'Every record was kept, and a new inspection has the Risk field');
    await shot(page, 'updated-app-risk-field');
    await page.keyboard.press('Escape');

    mcpLog = [];
    const agentV11 = await callTool('agent', 'module_list', {});
    const deftyV11 = deftyApps();
    const ownV11 = await callTool('owner', 'module_list', {});
    const v11 = listed(ownV11.payload);
    check(`${fixture.agentName} sees v1.1.0`, listed(agentV11.payload)?.version === '1.1.0', agentV11.text.slice(0, 300));
    check('Defty sees v1.1.0', deftyV11.some((entry) => entry.slug === app.slug && entry.version === '1.1.0'), JSON.stringify(deftyV11));
    check('His assistant sees v1.1.0', v11?.version === '1.1.0', ownV11.text.slice(0, 300));
    const withRisk = await callTool('owner', 'module_record_create', {
      module_id: v11.module_id, collection_key: app.collectionKey, data: { title: V11_RECORD, status: 'scheduled', risk: 'high' },
      expected_manifest_digest: v11.manifest_digest, idempotency_key: 'evidence-direct-risk-1',
    });
    check(`His assistant saves "${V11_RECORD}" with Risk: high`, !withRisk.isError && typeof withRisk.payload?.resource_id === 'string', withRisk.text.slice(0, 300));
    await caption(page, 'Defty, the agent and his assistant all see v1.1.0; the assistant saves an inspection with Risk: high');
    await showPanel(page, '4. After the update');
    await shot(page, 'everyone-sees-v11');

    await caption(page, `From task ${fixture.task.identifier} he attaches the assistant's inspection, "${DIRECT_RECORD}"`);
    const records = await taskAppRecords(page);
    await records.getByRole('button', { name: /Attach/ }).click();
    await page.getByPlaceholder('Search app records…').fill('South gate');
    await records.locator('button').filter({ hasText: DIRECT_RECORD }).first().click();
    await records.getByRole('link', { name: new RegExp(DIRECT_RECORD) }).first().waitFor();
    const recordsText = await textOf(records);
    check(`Task ${fixture.task.identifier}: App records lists both "${WEB_RECORD}" and "${DIRECT_RECORD}"`, recordsText.includes(WEB_RECORD) && recordsText.includes(DIRECT_RECORD), recordsText);
    await shot(page, 'task-attaches-record');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    question: 'How a new App connects to the rest of Deft (owner, 8 Dec 2026)',
    app: app.name,
    webRecordHref,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Connected-Apps evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
