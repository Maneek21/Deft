// Browser evidence for the default App read of assistants connected by
// sign-in link (#757), run on GitHub Actions only
// (.github/workflows/oauth-app-read-evidence.yml). Made-up people
// (apps/api/test/fixtures/seed-oauth-app-read-evidence.ts).
//
// Two made-up assistants register by the public registration endpoint:
// "Harbor Notes Assistant" asks for no scope; "Pier Desk Classic" registers
// the five read scopes assistants were given before this change.
// One video, one continuous take, each step named in a caption bar:
// 1. Ines Ward signs in.
// 2. Harbor Notes Assistant's consent page lists "All enabled workspace Apps
//    and their records (read only)", ticked by default (desktop).
// 3. The same page at phone width.
// 4. She allows access. The code is exchanged here; the granted scopes and
//    one MCP read of a Contacts record with that grant are shown in a card
//    (text only) and written to summary.json.
// 5. Pier Desk Classic's consent page: its five read scopes, no Apps line.
// The process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_OAUTH_EVIDENCE_FIXTURE;
const output = process.env.DEFT_OAUTH_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_OAUTH_EVIDENCE_FIXTURE and DEFT_OAUTH_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { ines, contacts } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const resource = `${apiBase}/api/mcp/v1`;
const REDIRECT = 'http://localhost:4999/callback';
const APPS_LINE = 'All enabled workspace Apps and their records (read only)';
const OLD_DEFAULTS = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar'];
const NEW_DEFAULTS = [...OLD_DEFAULTS, 'read:modules'];
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'oauth-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 60;
const CAPTION_LEAD_MS = 2500;
const HOLD_MS = 4500;

const summary = {
  lane: 'SECFIX (default App read for assistants connected by sign-in link)',
  pull_request: 757,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-oauth-app-read-evidence.ts)',
  switch: 'none',
  default_grant: null,
  default_grant_app_read: null,
  old_client: null,
  video_standard: {
    slow_mo_ms: 250, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; left out of the screenshots',
    answer_card: 'the granted scopes and the App read, built from text only; kept in the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
  },
  checks: [],
  screenshots: [],
  videos: [],
  console_errors: [],
};

let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, clean(error?.message ?? error).slice(0, 400));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 70)}.png`), fullPage: true }).catch(() => {});
  }
}
const showCaption = (text) => {
  if (window.top !== window) return;
  window.__evidenceCaption = text;
  const paint = () => {
    if (!document.body) return;
    let bar = document.getElementById('evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'evidence-caption';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
        + 'background:rgba(17,24,39,0.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;text-align:center;pointer-events:none';
      document.body.appendChild(bar);
    }
    bar.textContent = window.__evidenceCaption;
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paint, { once: true });
  else paint();
};
// The answer card: text nodes only, never HTML.
const paintCard = ({ heading, lines }) => {
  document.getElementById('evidence-card')?.remove();
  const card = document.createElement('div');
  card.id = 'evidence-card';
  card.style.cssText = 'margin:32px auto;max-width:640px;padding:16px 18px;border-radius:10px;background:#fff;color:#111827;'
    + 'box-shadow:0 8px 30px rgba(0,0,0,0.25);font:14px/1.5 system-ui,sans-serif;border-left:6px solid #16a34a';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:700;margin-bottom:8px';
  title.textContent = heading;
  card.appendChild(title);
  for (const line of lines) {
    const row = document.createElement('div');
    row.style.cssText = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;white-space:pre-wrap;word-break:break-word';
    row.textContent = line;
    card.appendChild(row);
  }
  document.body.appendChild(card);
};
let stepNumber = 0;
let currentCaption = '';
async function paintCaption(page) {
  if (currentCaption) await page.evaluate(showCaption, currentCaption).catch(() => {});
}
async function say(page, text) {
  stepNumber += 1;
  currentCaption = `${stepNumber}. ${text}`;
  await page.addInitScript(showCaption, currentCaption);
  await paintCaption(page);
  await page.waitForTimeout(CAPTION_LEAD_MS);
}
let shots = 0;
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
async function webmSeconds(file) {
  const data = await readFile(file);
  const head = data.subarray(0, Math.min(data.length, 65536));
  let scale = 1_000_000;
  const scaleAt = head.indexOf(Buffer.from([0x2a, 0xd7, 0xb1]));
  if (scaleAt >= 0) {
    const size = head[scaleAt + 3] & 0x7f;
    if (size >= 1 && size <= 6 && scaleAt + 4 + size <= head.length) scale = head.readUIntBE(scaleAt + 4, size);
  }
  for (const [marker, read] of [[0x88, (at) => head.readDoubleBE(at)], [0x84, (at) => head.readFloatBE(at)]]) {
    const at = head.indexOf(Buffer.from([0x44, 0x89, marker]));
    if (at >= 0 && at + 3 + (marker & 0x7f) <= head.length) {
      const value = read(at + 3);
      if (Number.isFinite(value) && value > 0) return (value * scale) / 1e9;
    }
  }
  const last = data.lastIndexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  if (last >= 0) {
    let at = last + 4;
    let length = 1;
    while (length < 8 && !(data[at] & (0x80 >> (length - 1)))) length += 1;
    at += length;
    if (data[at] === 0xe7) {
      const size = data[at + 1] & 0x7f;
      if (size >= 1 && size <= 6 && at + 2 + size <= data.length) return (data.readUIntBE(at + 2, size) * scale) / 1e9;
    }
  }
  return null;
}

// ---------- the API ----------
async function postJson(pathName, body, bearer) {
  const response = await fetch(`${apiBase}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
async function registerClient(name, scope) {
  const answer = await postJson('/oauth/register', {
    client_name: name, application_type: 'native', redirect_uris: [REDIRECT], ...(scope ? { scope } : {}),
  });
  assert.equal(answer.status, 201, `${name} registers: ${JSON.stringify(answer.body)}`);
  return answer.body.client_id;
}
function consentUrl(clientId, challenge) {
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'evidence-state',
    code_challenge: challenge, code_challenge_method: 'S256', resource,
  });
  return `${base}/oauth/authorize?${params}`;
}
async function mcpCall(token, name, args) {
  const answer = await postJson('/api/mcp/v1', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);
  const text = (answer.body?.result?.content ?? []).map((c) => c.text).join('');
  return { status: answer.status, isError: answer.body?.result?.isError === true || !!answer.body?.error, text };
}

// ---------- the journey ----------
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const assistantId = await registerClient('Harbor Notes Assistant');
const classicId = await registerClient('Pier Desk Classic', OLD_DEFAULTS.join(' '));

const browser = await chromium.launch({ headless: true, slowMo: 250 });
const viewport = { width: 1440, height: 960 };
const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
context.setDefaultTimeout(30_000);
context.setDefaultNavigationTimeout(120_000);
const page = await context.newPage();
page.on('pageerror', (error) => { const t = clean(error.message).slice(0, 300); if (!summary.console_errors.includes(t)) summary.console_errors.push(t); });
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  const text = clean(message.text()).slice(0, 300);
  if (text.startsWith('Failed to load resource')) return;
  if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
});
// The assistant's own callback page, served in the browser: the code arrives here.
await context.route(`${REDIRECT}**`, (route) => route.fulfill({
  status: 200, contentType: 'text/html',
  body: '<!doctype html><meta charset="utf-8"><title>Harbor Notes Assistant</title>'
    + '<body style="margin:0;background:#f3f4f6;font:16px system-ui,sans-serif"><h1 style="text-align:center;padding-top:32px;font-size:22px">Harbor Notes Assistant: connected to Deft</h1></body>',
}));

const appsLine = page.locator('label', { hasText: APPS_LINE });
try {
  await say(page, 'Ines Ward signs in to Harbor Lane Studio');
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').waitFor({ timeout: 120_000 });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await paintCaption(page);
  await page.locator('#login-email').fill(ines.email);
  await page.locator('#login-password').fill(fixture.password);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 120_000 });

  await say(page, 'Harbor Notes Assistant asks for no scope: its consent page offers read-only App records, ticked');
  await page.goto(consentUrl(assistantId, challenge), { waitUntil: 'domcontentloaded' });
  await page.getByText('Connect Deft to Harbor Notes Assistant?').waitFor({ timeout: 120_000 });
  await paintCaption(page);
  await check(page, 'the consent page lists the new Apps line, ticked by default', async () => {
    await appsLine.first().waitFor({ timeout: 60_000 });
    assert.equal(await appsLine.count(), 1);
    assert.equal(await appsLine.locator('input[type="checkbox"]').isChecked(), true);
    return clean(await appsLine.innerText());
  });
  await check(page, 'App write and App action lines are not ticked by default', async () => {
    for (const text of ['Create, update, and archive records in apps that are on', 'Discover, prepare, and invoke reviewed App actions as you']) {
      const line = page.locator('label', { hasText: text });
      if (await line.count() === 0) continue;
      assert.equal(await line.locator('input[type="checkbox"]').isChecked(), false, text);
    }
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'consent-default-desktop');

  await say(page, 'The same consent page at phone width');
  await page.setViewportSize({ width: 390, height: 844 });
  await appsLine.first().scrollIntoViewIfNeeded();
  await paintCaption(page);
  await check(page, 'at phone width the Apps line shows, ticked, inside the page', async () => {
    assert.equal(await appsLine.locator('input[type="checkbox"]').isChecked(), true);
    const box = await appsLine.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(scroll <= 1, `page scrolls sideways by ${scroll}px`);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'consent-default-phone');
  await page.setViewportSize(viewport);

  await say(page, 'Ines allows access; the assistant reads a Contacts record with the default grant');
  await Promise.all([
    page.waitForURL((u) => u.href.startsWith(REDIRECT), { timeout: 60_000 }),
    page.getByRole('button', { name: 'Allow access' }).click(),
  ]);
  const code = new URL(page.url()).searchParams.get('code');
  await check(page, 'the default grant holds the six read scopes, read:modules included, and no write or App scope', async () => {
    assert.ok(code, 'a code reached the assistant');
    const token = await postJson('/oauth/token', {
      grant_type: 'authorization_code', client_id: assistantId, code, redirect_uri: REDIRECT, code_verifier: verifier, resource,
    });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const scopes = String(token.body.scope ?? '').split(' ').filter(Boolean).sort();
    summary.default_grant = { client: 'Harbor Notes Assistant', scopes };
    assert.deepEqual(scopes, [...NEW_DEFAULTS].sort());
    summary.access_token_held = true;
    globalThis.__token = token.body.access_token;
    return scopes.join(' ');
  });
  await check(page, 'with the default grant, one MCP read of a Contacts record succeeds', async () => {
    const token = globalThis.__token;
    assert.ok(token, 'no token');
    const search = await mcpCall(token, 'search', { query: contacts[0].name, limit: 5 });
    const found = !search.isError && search.text.includes(`module_record:${contacts[0].id}`);
    const fetched = await mcpCall(token, 'fetch', { id: `module_record:${contacts[0].id}` });
    summary.default_grant_app_read = {
      app: 'Contacts (agent_access none)',
      search: { status: search.status, is_error: search.isError, found_record: found },
      fetch: { status: fetched.status, is_error: fetched.isError, includes_name: fetched.text.includes(contacts[0].name) },
    };
    assert.ok(found, `search: ${search.text.slice(0, 200)}`);
    assert.equal(fetched.isError, false, fetched.text.slice(0, 200));
    assert.ok(fetched.text.includes(contacts[0].name));
    const write = await mcpCall(token, 'module_record_create', {
      module_id: 'com.deft.contacts', collection_key: 'contacts', data: { name: 'Should Not Exist' }, idempotency_key: 'evidence-write',
    });
    summary.default_grant_app_read.write_refused = write.isError;
    assert.equal(write.isError, true, 'an App write with the default grant');
    await page.evaluate(paintCard, {
      heading: 'Harbor Notes Assistant, default grant',
      lines: [
        `scopes: ${summary.default_grant.scopes.join(' ')}`,
        `search "${contacts[0].name}": found the Contacts record`,
        `fetch module_record: ${contacts[0].name}`,
        'module_record_create: refused (needs write:modules)',
      ],
    });
  });
  await paintCaption(page);
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'default-grant-reads-app');

  await say(page, 'Pier Desk Classic registered the old five read scopes: no Apps line');
  await page.goto(consentUrl(classicId, challenge), { waitUntil: 'domcontentloaded' });
  await page.getByText('Connect Deft to Pier Desk Classic?').waitFor({ timeout: 120_000 });
  await paintCaption(page);
  await check(page, 'the old five-scope client is offered its five read scopes and no Apps line', async () => {
    await page.locator('input[type="checkbox"]').first().waitFor({ timeout: 60_000 });
    assert.equal(await page.locator('label', { hasText: APPS_LINE }).count(), 0);
    const boxes = await page.locator('label input[type="checkbox"]').count();
    summary.old_client = { client: 'Pier Desk Classic', registered: OLD_DEFAULTS, checkboxes: boxes, apps_line_shown: false };
    assert.equal(boxes, OLD_DEFAULTS.length);
    return `${boxes} lines`;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'consent-old-client');
} catch (error) {
  record('the journey ran to the end', false, clean(error?.message ?? error).slice(0, 400));
}

const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'oauth-consent-app-read.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/oauth-consent-app-read.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
  record('video is under 10 MB', size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  record(`video runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s`);
}
await browser.close().catch(() => {});
delete summary.access_token_held;
summary.passed = summary.checks.filter((c) => c.pass).length;
summary.failed = summary.checks.filter((c) => !c.pass).length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`${summary.passed} passed, ${summary.failed} failed`);
process.exit(failed > 0 ? 1 : 0);
