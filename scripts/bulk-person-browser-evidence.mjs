// Browser evidence for #727: a person's bulk import started through an outside
// assistant (their own MCP token) runs as them, even in an App closed to Defty
// and agents, and can only be approved in Deft's web app, never through MCP.
// Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-bulk-person-evidence.ts).
//
// One continuous video (desktop, light):
//   1. Asha Verma's assistant proposes a 2-row import over MCP (JSON-RPC).
//   2. Its MCP approval_approve is refused: "Approve this bulk import in Deft".
//   3. Asha, signed in to Deft, finds it in Inbox (Needs you), opens it and approves it.
//   4. The two rows are in the App once; the App is still closed to agents.
//   5. A single App edit through MCP goes straight in, with no approval.
// The MCP calls are made from this script and shown on a local panel page;
// the token itself is never shown.
//
// Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_BULK_PERSON_FIXTURE_PATH;
const output = process.env.DEFT_BULK_PERSON_EVIDENCE_DIR;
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
const REFUSAL = 'Approve this bulk import in Deft';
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

// ---------- MCP over JSON-RPC, as an outside assistant sends it ----------
const mcpLog = [];
let rpcId = 0;
async function rpc(method, params) {
  rpcId += 1;
  const response = await fetch(`${apiBase}/api/mcp/v1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fixture.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}
/** One tools/call. Returns the HTTP status, whether it is an error, its text and its parsed payload. */
async function callTool(name, args, shown) {
  const { status, body } = await rpc('tools/call', { name, arguments: args });
  const result = body?.result;
  const text = result?.content?.map((part) => part.text ?? '').join('\n') ?? body?.error?.message ?? '';
  let payload = null;
  // A result can carry more than one part (a module read adds its sources); the first is the answer.
  try { payload = JSON.parse(result?.content?.[0]?.text ?? ''); } catch { /* plain text */ }
  const isError = Boolean(body?.error) || result?.isError === true;
  mcpLog.push({ name, shown: shown ?? args, status, isError, text: text.slice(0, 700) });
  return { status, isError, text, payload };
}
/** The records of the App's Assets list, read with the same token. */
async function assets() {
  const { isError, text, payload } = await callTool('module_record_query', {
    module_id: fixture.moduleId, collection_key: fixture.collectionKey, limit: 50,
  }, { module_id: fixture.moduleId, collection_key: fixture.collectionKey });
  mcpLog.pop(); // reads are checks, not steps; keep the panel to the steps
  if (isError || !payload) throw new Error(`module_record_query failed: ${text.slice(0, 300)}`);
  const found = [];
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (typeof value.id === 'string' && typeof value.revision === 'number' && value.data && typeof value.data === 'object') {
      found.push(value);
      return;
    }
    Object.values(value).forEach(walk);
  };
  walk(payload);
  return found;
}
const serialsOf = (records) => records.map((record) => record.data.serial).sort();

const ROWS = [
  { serial: 'EQ-2041', item: 'Survey drone', location: 'Dock 2' },
  { serial: 'EQ-2042', item: 'Tide gauge', location: 'Pier 4' },
];

// ---------- The panel page that shows the MCP calls ----------
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
function panelHtml(title) {
  const entries = mcpLog.map((entry) => `
    <section class="call ${entry.isError ? 'refused' : 'ok'}">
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
    .req{color:#93c5fd} pre{margin:6px 0 8px;white-space:pre-wrap;word-break:break-word;color:#cbd5e1;font-size:13px}
  </style></head><body><h1>${escapeHtml(title)}</h1>
  <p class="sub">POST ${escapeHtml(apiBase)}/api/mcp/v1 · JSON-RPC 2.0 · Authorization: Bearer deft_mcp_•••• (${escapeHtml(fixture.person.name)}'s personal token)</p>
  ${entries}</body></html>`;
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
const visibleCount = (page, text) => page.locator('body > :not(#evidence-caption)').getByText(text, { exact: true }).filter({ visible: true }).count();

let panelTitle = 'MCP calls';
async function showPanel(page, title) {
  panelTitle = title;
  await page.goto(`${base}/__evidence/mcp?step=${mcpLog.length}`, { waitUntil: 'domcontentloaded' });
  await page.locator('h1').waitFor();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}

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

const appHref = `${base}/modules/${fixture.slug}/${fixture.collectionKey}`;
const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true } = {}, run) {
  const context = await browser.newContext({
    viewport: DESKTOP,
    locale: 'en-US',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.route(`${base}/__evidence/mcp**`, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: panelHtml(panelTitle) }));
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
let actionId = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page);
    for (const url of [`${base}/inbox`, appHref, `${base}/settings/apps`]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
    }
  });

  const { status: initStatus, body: init } = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'evidence-assistant', version: '1.0.0' },
  });
  check('The assistant connects with the personal token (MCP initialize)', initStatus === 200 && init?.result, JSON.stringify(init).slice(0, 300));
  check('Before the import the App has no records', (await assets()).length === 0);

  await journey('bulk-import-person', {}, async (page) => {
    // 1. The assistant proposes the import.
    await caption(page, `${fixture.person.name}'s own assistant, using her personal MCP token, proposes a 2-row import into ${fixture.appName}`);
    const proposal = await callTool('module_record_bulk_create', {
      module_id: fixture.moduleId,
      collection_key: fixture.collectionKey,
      expected_manifest_digest: fixture.manifestDigest,
      rows: ROWS.map((data) => ({ data })),
      idempotency_key: 'evidence-equipment-import-1',
    }, { module_id: fixture.moduleId, collection_key: fixture.collectionKey, rows: ROWS.map((data) => ({ data })) });
    check('MCP: the 2-row import is accepted for approval, not run', !proposal.isError && proposal.payload?.status === 'pending_approval'
      && typeof proposal.payload?.action_id === 'string', proposal.text);
    actionId = proposal.payload.action_id;
    check('MCP: nothing is imported yet', (await assets()).length === 0);
    await showPanel(page, `1. ${fixture.person.name}'s assistant proposes an import over MCP`);
    await caption(page, 'MCP answers: pending approval. Nothing is imported yet');
    await shot(page, 'mcp-import-proposed');

    // 2. The assistant tries to approve it itself.
    await caption(page, 'The assistant then tries to approve the import itself, with MCP approval_approve');
    const approval = await callTool('approval_approve', { action_id: actionId });
    check(`MCP: approval_approve is refused with "${REFUSAL}"`, approval.isError && approval.text.includes(REFUSAL), approval.text);
    check('MCP: still nothing imported after the refused approval', (await assets()).length === 0);
    await showPanel(page, '2. MCP approval_approve is refused');
    await caption(page, `Refused: "${REFUSAL}". A person approves this import only in Deft's web app`);
    await shot(page, 'mcp-approve-refused');

    // 3. The person approves it in Deft.
    await caption(page, `${fixture.person.name} signs in to Deft`);
    await signIn(page);
    await caption(page, 'Her Inbox: the import waits under Needs you');
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    const needsYou = page.getByRole('tab', { name: /Needs you/ });
    await needsYou.waitFor();
    check('Inbox opens on Needs you', await needsYou.getAttribute('aria-selected') === 'true');
    const card = page.locator(`#approval-${actionId}`);
    await card.waitFor();
    await caption(page, 'She opens the import: 2 Assets records from her assistant');
    await page.goto(`${base}/inbox?tab=approvals&action=${encodeURIComponent(actionId)}`, { waitUntil: 'domcontentloaded' });
    await card.waitFor();
    await card.scrollIntoViewIfNeeded();
    const cardText = (await card.innerText()).replace(/\s+/g, ' ');
    check('Inbox: the card is the 2-row import, proposed by the person (not Defty or an agent)',
      /Import 2 Assets records/.test(cardText) && /Proposed through MCP/.test(cardText) && !/Defty/.test(cardText)
        && ROWS.every((row) => cardText.includes(row.serial)), cardText);
    const listed = await page.evaluate(async (url) => {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token') ?? ''}` } });
      return response.json().catch(() => null);
    }, `${apiBase}/api/inbox?kind=pending_approval`);
    const item = (listed?.items ?? []).find((entry) => entry.approval?.action_id === actionId || entry.approval?.id === actionId);
    check('Inbox API: the import is listed as proposed by the person (proposer "user")', item?.approval?.proposer === 'user',
      JSON.stringify(item ?? listed).slice(0, 300));
    const approveButton = card.getByRole('button', { name: 'Approve import' });
    await approveButton.waitFor();
    await shot(page, 'inbox-needs-you-import');
    await caption(page, 'She approves it in Deft');
    const [approveResponse] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/api/agent/actions/${actionId}/approve`),
      approveButton.click(),
    ]);
    const approveBody = await approveResponse.json().catch(() => ({}));
    check('Web: the approval succeeds (200, not pending, no error)', approveResponse.status() === 200 && approveBody.status !== 'pending' && !approveBody.error,
      `${approveResponse.status()} ${JSON.stringify(approveBody).slice(0, 300)}`);

    // 4. The rows are in the App, once.
    const afterImport = await assets();
    check('The App holds exactly the 2 imported rows, once each', JSON.stringify(serialsOf(afterImport)) === JSON.stringify(ROWS.map((row) => row.serial).sort()),
      JSON.stringify(serialsOf(afterImport)));
    await caption(page, `${fixture.appName}: the 2 rows are there, once each`);
    await page.goto(appHref, { waitUntil: 'domcontentloaded' });
    for (const row of ROWS) {
      await page.getByText(row.serial, { exact: true }).filter({ visible: true }).first().waitFor();
      check(`App list: ${row.serial} (${row.item}) shows once`, await visibleCount(page, row.serial) === 1);
    }
    await shot(page, 'app-rows-imported-once');
    await caption(page, `Settings > Apps: ${fixture.appName} is still closed to Defty and agents (No access)`);
    await page.goto(`${base}/settings/apps`, { waitUntil: 'domcontentloaded' });
    const access = page.getByRole('combobox', { name: `What Defty and agents can do in ${fixture.appName}` }).first();
    const accessShown = await access.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
    if (accessShown) {
      await access.scrollIntoViewIfNeeded();
      check(`Settings: ${fixture.appName} is closed to agents (No access)`, await access.inputValue() === 'none');
      await page.waitForTimeout(HOLD_MS);
    } else {
      // The picker sits behind the App's tile on some layouts; the API answer is the check then.
      const installation = await page.evaluate(async (url) => {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token') ?? ''}` } });
        return response.json().catch(() => null);
      }, `${apiBase}/api/modules/${fixture.slug}`);
      check(`Settings: ${fixture.appName} is closed to agents (No access)`, JSON.stringify(installation ?? {}).includes('"agent_access":"none"'), JSON.stringify(installation).slice(0, 300));
    }

    // 5. A single edit through MCP goes straight in.
    await caption(page, 'Back in the assistant: one single App edit over MCP, moving the survey drone to the Workshop');
    const drone = afterImport.find((record) => record.data.serial === ROWS[0].serial);
    const edit = await callTool('module_record_update', {
      record_id: drone.id,
      patch: { location: 'Workshop' },
      expected_revision: drone.revision,
      expected_manifest_digest: fixture.manifestDigest,
      idempotency_key: 'evidence-equipment-edit-1',
    }, { record_id: drone.id, patch: { location: 'Workshop' }, expected_revision: drone.revision });
    check('MCP: the single edit goes straight in (no approval)', !edit.isError && edit.payload?.status !== 'pending_approval' && !edit.payload?.action_id, edit.text);
    const afterEdit = await assets();
    const droneNow = afterEdit.find((record) => record.data.serial === ROWS[0].serial);
    check('The edit is saved: the drone is in the Workshop, and the App still has 2 rows',
      droneNow?.data.location === 'Workshop' && afterEdit.length === 2, JSON.stringify(afterEdit.map((record) => record.data)));
    await showPanel(page, '3. A single App edit over MCP goes straight in');
    await caption(page, 'MCP answers with the saved record: no approval needed for a single edit');
    await shot(page, 'mcp-single-edit-direct');
    await caption(page, `${fixture.appName} shows the edit, and nothing waits in Asha's Inbox`);
    await page.goto(appHref, { waitUntil: 'domcontentloaded' });
    await page.getByText('Workshop', { exact: true }).filter({ visible: true }).first().waitFor();
    check('App list: the drone now shows Workshop, 2 rows in all', await visibleCount(page, 'Workshop') === 1
      && await visibleCount(page, ROWS[0].serial) === 1 && await visibleCount(page, ROWS[1].serial) === 1);
    await shot(page, 'app-single-edit-shown');
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Nothing is waiting on you.').waitFor();
    check('Inbox: nothing is waiting on her after the single edit', true);
    await page.waitForTimeout(HOLD_MS);
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 727,
    actionId,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
    mcpCalls: mcpLog.map(({ name, status, isError }) => ({ name, status, isError })),
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Bulk-import evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
