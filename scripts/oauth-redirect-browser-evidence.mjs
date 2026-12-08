// Browser evidence for the OAuth redirect URI rule (#730), run on GitHub
// Actions only (.github/workflows/oauth-redirect-evidence.yml). One made-up
// person (apps/api/test/fixtures/seed-oauth-redirect-evidence.ts).
//
// Four videos, one continuous take per journey. Each step is named in a
// caption bar that stays on through page loads, starts after the caption has
// had time to be read, and is held on its final state:
// 1. connector-https: a connector with an https callback is registered; its
//    authorize page sends Ines to sign in and back; Allow lands on the
//    callback with a code, and the code is exchanged for a token.
// 2. connector-loopback: the same for a callback on http://127.0.0.1:<port>,
//    as command-line clients do it; then Cancel lands on the same callback
//    with error=access_denied.
// 3. stored-client-refused: a client stored before the rule, whose redirect
//    URI is not https or loopback http: the authorize page shows the refusal,
//    offers no Allow or Cancel, and stays where it is.
// 4. page-guard: the page's own check, with the API's two answers replaced
//    by what a server without the rule would send: Allow and Cancel both
//    stay on the page and say the return address is not allowed.
// Registration is checked through the API: every refused URI gets 400 and
// stores no client. Every check goes to summary.json; the process exits 1 if
// any check failed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_OAUTH_EVIDENCE_FIXTURE;
const output = process.env.DEFT_OAUTH_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_OAUTH_EVIDENCE_FIXTURE and DEFT_OAUTH_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const owner = fixture.owner;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'oauth-evidence-raw-video');
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 120;
const CAPTION_LEAD_MS = 3000;
const HOLD_MS = 1500;

const HTTPS_CALLBACK = 'https://connector.example.test/oauth/callback';
const LOOPBACK_PORT = 53682;
const LOOPBACK_CALLBACK = `http://127.0.0.1:${LOOPBACK_PORT}/callback`;
const GUARD_TEXT = 'This app\'s return address is not allowed, so Deft did not send you back to it. Close this window and connect the app again.';
const REFUSAL_TEXT = 'redirect_uri must use https, or http on localhost, 127.0.0.1 or [::1]';
const MARKER = '__oauthEvidenceRan';

const summary = {
  lane: 'SECFIX (OAuth redirect URIs)',
  pull_request: 730,
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  feature_head: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-oauth-redirect-evidence.ts)',
  switch: 'none',
  video_standard: {
    slow_mo_ms: 300, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; stays on through page loads; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
    closing_hold: 'none: a video ends after its last step\'s usual hold',
  },
  checks: [],
  notes: [],
  registration: [],
  screenshots: [],
  videos: [],
  issues: [],
  console_errors: [],
};

// ---------- checks, captions, screenshots and videos ----------
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const note = (text) => { summary.notes.push(text); console.log(`NOTE ${text}`); };
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, clean(error?.message ?? error).slice(0, 400));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 70)}.png`), fullPage: true }).catch(() => {});
    throw error;
  }
}
async function journey(name, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`journey "${name}" stopped: ${clean(error?.message ?? error).slice(0, 300)}`);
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
const captions = new WeakMap();
const stepCounts = new WeakMap();
async function paintCaption(page) {
  const text = captions.get(page);
  if (text) await page.evaluate(showCaption, text).catch(() => {});
}
function narrator(page) {
  let number = 0;
  return async (text) => {
    number += 1;
    stepCounts.set(page, number);
    const caption = `${number}. ${text}`;
    captions.set(page, caption);
    await page.addInitScript(showCaption, caption);
    await paintCaption(page);
  };
}
async function step(page, say, title, fn) {
  await say(title);
  await page.waitForTimeout(CAPTION_LEAD_MS);
  await check(page, title, fn);
  await paintCaption(page);
  await page.waitForTimeout(HOLD_MS);
  await lookForIssuesPill(page, title);
}
let shots = 0;
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
const errors = [];
const consoleErrors = new WeakMap();
const watch = (page, label) => {
  consoleErrors.set(page, []);
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${label}: ${response.status()} ${response.url().split('?')[0]}`); });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = clean(message.text()).slice(0, 300);
    if (text.startsWith('Failed to load resource')) return;
    consoleErrors.get(page).push(text);
    if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
  });
};
/**
 * The dev build's "Issues" pill, as it reads; null when it is not showing.
 * Next 16 keeps the pill's button in the page with no issues too (nothing is
 * drawn), so it counts only when it is visible and names what it counts.
 */
async function issuesPill(page) {
  const buttons = page.locator('button[aria-label="Open issues overlay"]');
  const count = await buttons.count().catch(() => 0);
  for (let at = 0; at < count; at += 1) {
    const button = buttons.nth(at);
    if (!await button.isVisible().catch(() => false)) continue;
    const text = clean(await button.innerText().catch(() => ''));
    if (/\b(?:Issues?|Insights?)\b/.test(text)) return text;
  }
  return null;
}
const pillsSeen = new WeakMap();
async function lookForIssuesPill(page, stepTitle) {
  if (page.isClosed() || !new URL(page.url()).origin.startsWith(base)) return;
  const pill = await issuesPill(page);
  if (pill === null) return;
  const seen = pillsSeen.get(page) ?? [];
  seen.push({ step: stepTitle, pill, reported: [...new Set(consoleErrors.get(page) ?? [])] });
  pillsSeen.set(page, seen);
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

// ---------- the connector's side: callbacks and the token exchange ----------
/** Text for an HTML page, as text: the callback's query is whatever was sent. */
const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** A small page for a connector's callback: what it received, nothing more. */
const callbackPage = (title, query) => {
  const rows = [...new URLSearchParams(query)].map(([key, value]) => {
    const shown = key === 'code' ? `${value.slice(0, 12)}…` : value;
    return `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(shown)}</td></tr>`;
  }).join('');
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:16px/1.5 system-ui,sans-serif;margin:0;background:#f4f6f8;color:#111827">
<main style="max-width:640px;margin:80px auto;padding:28px;background:#fff;border:1px solid #d1d5db;border-radius:12px">
<h1 style="font-size:22px;margin:0 0 6px">${title}</h1><p style="margin:0 0 16px;color:#4b5563">The connector's own page: Deft sent the browser back here.</p>
<table id="received" style="border-collapse:collapse">${rows}</table></main></body>`;
};
const loopback = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', LOOPBACK_CALLBACK);
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(callbackPage('Local connector (command line) received the answer', url.search));
});
await new Promise((resolve) => loopback.listen(LOOPBACK_PORT, '127.0.0.1', resolve));

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
async function register(redirectUris, name) {
  const response = await fetch(`${apiBase}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris, scope: 'read:workspace read:tasks' }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const authorizeUrl = (clientId, redirectUri, challenge, state) => `${base}/oauth/authorize?${new URLSearchParams({
  response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: 'read:workspace read:tasks',
  state, code_challenge: challenge, code_challenge_method: 'S256',
})}`;
async function exchange(clientId, redirectUri, code, verifier) {
  const response = await fetch(`${apiBase}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

// ---------- the browser ----------
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext(video) {
  const viewport = { width: 1440, height: 960 };
  const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
  context.setDefaultTimeout(30_000);
  context.setDefaultNavigationTimeout(120_000);
  // The https callback's host does not exist: the connector's page is drawn here.
  await context.route(`${new URL(HTTPS_CALLBACK).origin}/**`, (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: callbackPage('Notebook Sync (https connector) received the answer', new URL(route.request().url()).search),
  }));
  contexts.push({ context, video });
  return context;
}
async function finish(context, page) {
  const entry = contexts.find((c) => c.context === context);
  const video = page?.video();
  await context.close().catch(() => {});
  if (!entry?.video || !page) return;
  const seen = pillsSeen.get(page) ?? [];
  for (const one of seen) summary.issues.push({ video: `videos/${entry.video}.webm`, ...one });
  const first = seen[0];
  record(`video ${entry.video}.webm shows no "Issues" pill from the dev build, at any step`, seen.length === 0,
    first ? `"${first.pill}" at step "${first.step}"; the page had reported: ${first.reported.join(' | ').slice(0, 300) || 'nothing through console.error'}` : undefined);
  if (!video) return;
  const target = path.join(videoDir, `${entry.video}.webm`);
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: `videos/${entry.video}.webm`, megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepCounts.get(page) ?? 0 });
  record(`video ${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  record(`video ${entry.video}.webm runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds, with nothing held at the end to lengthen it`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s, ${stepCounts.get(page) ?? 0} steps`);
}
async function openJourney(video) {
  const context = await newContext(video);
  const page = await context.newPage();
  watch(page, video);
  return { context, page, say: narrator(page) };
}
/** The connector opens Deft's authorize page; Deft asks Ines to sign in, then brings her back to it. */
async function signInThroughAuthorize(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((u) => u.pathname === '/login', { timeout: 120_000 });
  await page.locator('#login-email').waitFor();
  await paintCaption(page);
  await page.locator('#login-email').fill(owner.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((u) => u.pathname === '/oauth/authorize', { timeout: 120_000 });
  await paintCaption(page);
}
const consentHeading = (page, name) => page.getByRole('heading', { name: `Connect Deft to ${name}?` });
const allowButton = (page) => page.getByRole('button', { name: 'Allow access' });
const cancelButton = (page) => page.getByRole('button', { name: 'Cancel' });
const markerRan = (page) => page.evaluate((key) => window[key] === 1, MARKER).catch(() => false);

let exitCode = 0;
try {
  // ---- Registration, through the API: every URI the rule refuses gets 400 and stores no client ----
  const refused = [
    'javascript://localhost/%0awindow.__oauthEvidenceRan=1//',
    'javascript://127.0.0.1/%0awindow.__oauthEvidenceRan=1//',
    'data://localhost/text/html,hello',
    'vbscript://localhost/msgbox',
    'file://localhost/etc/hosts',
    'http://connector.example.test/callback',
    'https://someone@connector.example.test/callback',
    'https://connector.example.test/callback#part',
    'https://@connector.example.test/callback',
    'http://127.1/callback',
    'http://0x7f.1/callback',
    ' https://connector.example.test/callback',
    'https://connector.example.test/callback ',
    'https://connector.example.test/call\tback',
  ];
  for (const uri of refused) {
    const answer = await register([uri], 'Refused Connector');
    summary.registration.push({ redirect_uri: uri, status: answer.status, error: answer.body.error ?? null, client_id: answer.body.client_id ?? null });
    record(`registration refuses ${uri.trim().split(':')[0]}: ${JSON.stringify(uri).slice(0, 62)}`, answer.status === 400 && !answer.body.client_id, `${answer.status} ${answer.body.error ?? ''}`.trim());
  }
  const https = await register([HTTPS_CALLBACK], 'Notebook Sync');
  record('registration accepts an https callback', https.status === 201 && Boolean(https.body.client_id), `${https.status}`);
  const local = await register([LOOPBACK_CALLBACK], 'Local Notebook CLI');
  record('registration accepts a loopback http callback (127.0.0.1 with a port)', local.status === 201 && Boolean(local.body.client_id), `${local.status}`);
  for (const uri of ['http://localhost:3999/callback', 'http://[::1]:8080/callback']) {
    const answer = await register([uri], 'Loopback Connector');
    record(`registration accepts ${uri}`, answer.status === 201 && Boolean(answer.body.client_id), `${answer.status}`);
  }
  await writeFile(path.join(output, 'registration.json'), JSON.stringify(summary.registration, null, 2));

  // ---- 1. A connector with an https callback ----
  await journey('connector-https', async () => {
    const { context, page, say } = await openJourney('connector-https');
    try {
      const { verifier, challenge } = pkce();
      let code = null;
      await step(page, say, 'Notebook Sync (an https connector) opens Deft\'s authorize page; Deft asks Ines Calder (owner) to sign in', async () => {
        await page.goto(authorizeUrl(https.body.client_id, HTTPS_CALLBACK, challenge, 'https-state-1'), { waitUntil: 'domcontentloaded' });
        await page.waitForURL((u) => u.pathname === '/login', { timeout: 120_000 });
        await page.locator('#login-email').waitFor();
      });
      await step(page, say, 'She signs in and is brought back to the authorize page', async () => {
        await page.locator('#login-email').fill(owner.email);
        await page.locator('#login-password').fill(fixture.password);
        await page.getByRole('button', { name: /Sign [Ii]n/ }).click();
        await page.waitForURL((u) => u.pathname === '/oauth/authorize', { timeout: 120_000 });
        await consentHeading(page, 'Notebook Sync').waitFor({ timeout: 60_000 });
      });
      await step(page, say, 'The page names the connector and what it may read; Allow and Cancel are offered', async () => {
        await allowButton(page).waitFor();
        await cancelButton(page).waitFor();
        await shot(page, 'https-consent');
      });
      await step(page, say, 'Allow: Deft sends her back to the connector\'s https callback with a code', async () => {
        await allowButton(page).click();
        await page.waitForURL((u) => u.href.startsWith(`${HTTPS_CALLBACK}?`), { timeout: 60_000 });
        const landed = new URL(page.url());
        code = landed.searchParams.get('code');
        assert(code?.startsWith('deft_oac_'), 'the callback received a code');
        assert.equal(landed.searchParams.get('state'), 'https-state-1');
        await page.locator('#received').waitFor();
        await shot(page, 'https-callback-code');
        return `landed on ${landed.origin}${landed.pathname}`;
      });
      await step(page, say, 'The code is refused for another connector, and for the callback with a space added before it', async () => {
        const other = await exchange(local.body.client_id, HTTPS_CALLBACK, code, verifier);
        assert.equal(other.status, 400, JSON.stringify(other.body).slice(0, 200));
        assert.equal(other.body.access_token, undefined);
        const spaced = await exchange(https.body.client_id, ` ${HTTPS_CALLBACK}`, code, verifier);
        assert.equal(spaced.status, 400, JSON.stringify(spaced.body).slice(0, 200));
        assert.equal(spaced.body.access_token, undefined);
        return `${other.status} ${other.body.error}; ${spaced.status} ${spaced.body.error}`;
      });
      await step(page, say, 'The connector exchanges the code for a token', async () => {
        const token = await exchange(https.body.client_id, HTTPS_CALLBACK, code, verifier);
        assert.equal(token.status, 200, JSON.stringify(token.body).slice(0, 200));
        assert(token.body.access_token, 'an access token');
        return 'token issued';
      });
      await step(page, say, 'The same code sent again is refused: no second token', async () => {
        const again = await exchange(https.body.client_id, HTTPS_CALLBACK, code, verifier);
        assert.equal(again.status, 400, JSON.stringify(again.body).slice(0, 200));
        assert.equal(again.body.access_token, undefined);
        return `${again.status} ${again.body.error}`;
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 2. A loopback connector, as command-line clients do it; then Cancel ----
  await journey('connector-loopback', async () => {
    const { context, page, say } = await openJourney('connector-loopback');
    try {
      const first = pkce();
      let code = null;
      await step(page, say, 'Local Notebook CLI (callback on http://127.0.0.1) opens the authorize page; Ines Calder signs in', async () => {
        await signInThroughAuthorize(page, authorizeUrl(local.body.client_id, LOOPBACK_CALLBACK, first.challenge, 'cli-state-1'));
        await consentHeading(page, 'Local Notebook CLI').waitFor({ timeout: 60_000 });
      });
      await step(page, say, 'The authorize page for the local connector: Allow and Cancel are offered', async () => {
        await allowButton(page).waitFor();
        await shot(page, 'loopback-consent');
      });
      await step(page, say, `Allow: Deft sends her back to ${LOOPBACK_CALLBACK} with a code`, async () => {
        await allowButton(page).click();
        await page.waitForURL((u) => u.href.startsWith(`${LOOPBACK_CALLBACK}?`), { timeout: 60_000 });
        code = new URL(page.url()).searchParams.get('code');
        assert(code?.startsWith('deft_oac_'), 'the callback received a code');
        await page.locator('#received').waitFor();
        await shot(page, 'loopback-callback-code');
      });
      await step(page, say, 'The local connector exchanges the code for a token', async () => {
        const token = await exchange(local.body.client_id, LOOPBACK_CALLBACK, code, first.verifier);
        assert.equal(token.status, 200, JSON.stringify(token.body).slice(0, 200));
        assert(token.body.access_token, 'an access token');
        return 'token issued';
      });
      await step(page, say, 'The same code sent again is refused: no second token', async () => {
        const again = await exchange(local.body.client_id, LOOPBACK_CALLBACK, code, first.verifier);
        assert.equal(again.status, 400, JSON.stringify(again.body).slice(0, 200));
        assert.equal(again.body.access_token, undefined);
        return `${again.status} ${again.body.error}`;
      });
      const second = pkce();
      await step(page, say, 'The connector asks again; this time she is already signed in', async () => {
        await page.goto(authorizeUrl(local.body.client_id, LOOPBACK_CALLBACK, second.challenge, 'cli-state-2'), { waitUntil: 'domcontentloaded' });
        await consentHeading(page, 'Local Notebook CLI').waitFor({ timeout: 60_000 });
        await cancelButton(page).waitFor();
      });
      await step(page, say, 'Cancel: Deft sends her back to the same callback with error=access_denied', async () => {
        await cancelButton(page).click();
        await page.waitForURL((u) => u.href.startsWith(`${LOOPBACK_CALLBACK}?`), { timeout: 60_000 });
        const landed = new URL(page.url());
        assert.equal(landed.searchParams.get('error'), 'access_denied');
        assert.equal(landed.searchParams.get('state'), 'cli-state-2');
        assert.equal(landed.searchParams.get('code'), null, 'no code on Cancel');
        await page.locator('#received').waitFor();
        await shot(page, 'loopback-cancel');
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 3. A client stored before the rule: refused, and the page stays ----
  await journey('stored-client-refused', async () => {
    const { context, page, say } = await openJourney('stored-client-refused');
    try {
      const { challenge } = pkce();
      const url = authorizeUrl(fixture.storedBad.clientId, fixture.storedBad.redirectUri, challenge, 'old-state-1');
      await step(page, say, `${fixture.storedBad.name}, stored by an earlier release with a redirect URI the rule refuses, opens the authorize page`, async () => {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForURL((u) => u.pathname === '/login', { timeout: 120_000 });
        await page.locator('#login-email').waitFor();
      });
      await step(page, say, 'Ines Calder signs in and is brought back to the authorize page', async () => {
        await page.locator('#login-email').fill(owner.email);
        await page.locator('#login-password').fill(fixture.password);
        await page.getByRole('button', { name: /Sign [Ii]n/ }).click();
        await page.waitForURL((u) => u.pathname === '/oauth/authorize', { timeout: 120_000 });
      });
      await step(page, say, 'Deft refuses the client: the page says why and offers no Allow or Cancel', async () => {
        await page.getByText(REFUSAL_TEXT).waitFor({ timeout: 60_000 });
        assert.equal(await allowButton(page).count(), 0, 'no Allow');
        assert.equal(await cancelButton(page).count(), 0, 'no Cancel');
        await shot(page, 'stored-client-refused');
      });
      await step(page, say, 'Nothing happens on its own: the page stays where it is', async () => {
        await page.waitForTimeout(3000);
        assert.equal(new URL(page.url()).pathname, '/oauth/authorize');
        assert.equal(await markerRan(page), false, 'the stored URI never ran');
      });
      await step(page, say, 'A reload asks again, and is refused again', async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByText(REFUSAL_TEXT).waitFor({ timeout: 60_000 });
        assert.equal(await allowButton(page).count(), 0);
        assert.equal(await markerRan(page), false);
      });
      await step(page, say, 'The API refuses this client\'s Allow too, and issues no code', async () => {
        const answer = await page.evaluate(async ({ apiBase: api, body }) => {
          const token = localStorage.getItem('deft-access-token') ?? '';
          const response = await fetch(`${api}/api/oauth/authorize`, {
            method: 'POST', credentials: 'include',
            headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
          });
          return { status: response.status, body: await response.json().catch(() => ({})) };
        }, { apiBase, body: Object.fromEntries(new URL(url).searchParams) });
        assert.equal(answer.status === 400 || answer.status === 401, true, `answered ${answer.status}`);
        assert.equal(answer.body.redirect_to, undefined, 'nothing to navigate to');
        return `${answer.status} ${answer.body.error ?? answer.body.code ?? ''}`.trim();
      });
    } finally {
      await finish(context, page);
    }
  });

  // ---- 4. The page's own check, with the API answering as a server without the rule would ----
  await journey('page-guard', async () => {
    const { context, page, say } = await openJourney('page-guard');
    try {
      const { challenge } = pkce();
      const badUri = fixture.storedBad.redirectUri;
      const url = authorizeUrl(fixture.storedBad.clientId, badUri, challenge, 'guard-state-1');
      await step(page, say, 'This take checks the page itself: the API\'s answers are replaced by what a server without the rule would send', async () => {
        await page.route((u) => u.href.startsWith(`${apiBase}/api/oauth/authorize/preview?`), (route) => route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            issuer: apiBase,
            client: { client_id: fixture.storedBad.clientId, client_name: fixture.storedBad.name, client_uri: null, logo_uri: null },
            resource: `${apiBase}/api/mcp/v1`, scopes: ['read:workspace'], available_scopes: ['read:workspace'],
            scope_selection_mode: 'client-requested', profile: 'knowledge',
          }),
        }));
        await page.route((u) => u.href === `${apiBase}/api/oauth/authorize`, (route) => (route.request().method() === 'POST'
          ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ redirect_to: `${badUri}?code=deft_oac_example&state=guard-state-1` }) })
          : route.continue()));
        note('page-guard: the preview and Allow answers are replaced in the browser by what a server without the rule would send; registration, the stored client and the real API are covered by the other journeys and checks.');
        await signInThroughAuthorize(page, url);
      });
      await step(page, say, `The page shows ${fixture.storedBad.name} with Allow and Cancel`, async () => {
        await consentHeading(page, fixture.storedBad.name).waitFor({ timeout: 60_000 });
        await allowButton(page).waitFor();
        await shot(page, 'guard-consent');
      });
      await step(page, say, 'Allow: the return address is not http or https, so the page stays and says so', async () => {
        await allowButton(page).click();
        await page.getByText(GUARD_TEXT).waitFor({ timeout: 30_000 });
        await page.waitForTimeout(1500);
        assert.equal(new URL(page.url()).pathname, '/oauth/authorize');
        assert.equal(await markerRan(page), false, 'the return address never ran');
        await shot(page, 'guard-allow-stays');
      });
      await step(page, say, 'Cancel: the same, the page stays and says so', async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await cancelButton(page).waitFor({ timeout: 60_000 });
        await cancelButton(page).click();
        await page.getByText(GUARD_TEXT).waitFor({ timeout: 30_000 });
        await page.waitForTimeout(1500);
        assert.equal(new URL(page.url()).pathname, '/oauth/authorize');
        assert.equal(await markerRan(page), false);
        await shot(page, 'guard-cancel-stays');
      });
      await step(page, say, 'Still on the authorize page, with nothing run', async () => {
        await page.waitForTimeout(2000);
        assert.equal(new URL(page.url()).pathname, '/oauth/authorize');
        assert.equal(await markerRan(page), false);
      });
    } finally {
      await finish(context, page);
    }
  });

  record('no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  loopback.close();
  summary.passed = summary.checks.filter((c) => c.pass).length;
  summary.failed = summary.checks.filter((c) => !c.pass).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`${summary.passed} passed, ${summary.failed} failed`);
}
if (failed > 0 || exitCode !== 0) process.exit(1);
