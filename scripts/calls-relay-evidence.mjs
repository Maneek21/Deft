// Evidence pack for #782: calls connect through a relay (TURN) on strict networks. CI only
// (see .github/workflows/calls-relay-evidence.yml).
//
// Two real browsers (Chromium, with a fake microphone) in one real call, against a real API and a disposable
// database. Two phases, because the TURN settings are read by the API process:
//   stun   no TURN settings: the call servers are exactly today's public STUN servers, a normal call connects
//          directly, and a call on a strict network (the browsers forced to relay only) cannot connect at all
//   relay  TURN settings pointed at a stand-in for Cloudflare's API, which hands out a CI-only coturn: the same
//          strict-network call connects, every connection goes through the relay, audio flows both ways, a guest
//          leaves and joins again, Cloudflare is asked once for all of it, and the token is nowhere to be seen
//
// A "strict network" is made by wrapping RTCPeerConnection before any page script runs and setting
// iceTransportPolicy 'relay': the browser then offers only relay addresses, as on a network that blocks direct
// connections. The app's own code is unchanged.
//
// Writes NN-name.png screenshots, videos/*.webm (one per person per journey, with a caption bar naming each step),
// summary.json (every check, pass or fail) and failures/*. Every person and company is made up.
import { readFile, mkdir, writeFile, stat, rm, appendFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const phase = process.argv[2] === 'relay' ? 'relay' : 'stun';
const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const standinBase = process.env.STANDIN_URL ?? 'http://127.0.0.1:3480';
const turnHost = process.env.TURN_HOST ?? '';
// The stand-in's token, given to this script only so it can look for it. It is never written anywhere.
const turnToken = process.env.EVIDENCE_TURN_TOKEN ?? '';
const budgetMs = Number(process.env.DEFT_EVIDENCE_BUDGET_MS ?? 12 * 60_000);
const deadline = Date.now() + budgetMs;
const SLOW_MO = 250;
const HOLD_MS = 1_500;
const SHOT_HOLD_MS = 1_000;
const MIN_VIDEO_SECONDS = 30;
const STUN_END_HOLD_MS = 5_000;
const CONNECT_MS = 45_000;
const STRICT_WAIT_MS = 20_000;
const DEFAULT_STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }];

await mkdir(path.join(output, 'videos'), { recursive: true });
await mkdir(path.join(output, 'failures'), { recursive: true });
const summaryPath = path.join(output, 'summary.json');
const statePath = path.join(output, 'state.json');
const httpLog = path.join(output, 'http-4xx-5xx.log');
const readJson = async (file, fallback) => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } };
const state = await readJson(statePath, { shots: 0 });
const prior = await readJson(summaryPath, null);
const checks = prior?.checks ?? [];
const videos = prior?.videos ?? [];
const pageErrors = prior?.pageErrors ?? [];
const consoleErrors = prior?.consoleErrors ?? [];
// Every answer from the API the browsers saw, scanned for the token as it arrives; only counts are kept.
const scanned = prior?.scanned ?? { responses: 0, bytes: 0, withToken: [] };

const CONSOLE_ALLOWED = [
  {
    pattern: /Failed to load resource: the server responded with a status of (401|403)\b/,
    reason: 'The refusal checks ask for the call servers with no sign-in and as a removed member; each refusal is asserted. A 401 is also an expired sign-in token being renewed.',
  },
];
function recordConsoleError(context, text, url) {
  const clean = String(text).replace(/\s+/g, ' ').slice(0, 600);
  const known = consoleErrors.find((entry) => entry.phase === phase && entry.context === context && entry.text === clean);
  if (known) { known.count += 1; return; }
  const allowed = CONSOLE_ALLOWED.find((entry) => entry.pattern.test(clean));
  consoleErrors.push({ phase, context, text: clean, page: String(url).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id'), count: 1, allowed: allowed?.reason ?? null });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
async function until(read, timeout, message) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await read(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${message} (waited ${Math.round(timeout / 1000)}s; last: ${JSON.stringify(last?.message ?? last)?.slice(0, 600)})`);
    await sleep(500);
  }
}

async function writeSummary() {
  const failed = checks.filter((check) => check.status === 'fail').length;
  await writeFile(summaryPath, JSON.stringify({
    feature: 'calls-relay-782',
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    settings: {
      stun: 'CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN unset',
      relay: 'CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN set (a CI-only token made for this run), CLOUDFLARE_REALTIME_API_URL pointed at the stand-in on 127.0.0.1',
    },
    totals: { checks: checks.length, passed: checks.length - failed, failed },
    allPassed: failed === 0 && checks.length > 0,
    knownLimits: [
      'Cloudflare itself is not called: a stand-in answers in its documented shape (generate-ice-servers), and hands out a CI coturn with a static user, where Cloudflare hands out credentials that expire.',
      'A strict network is made by forcing the browsers to relay only (iceTransportPolicy relay), not by a firewall; both browsers run on one CI machine.',
      'The fake microphone is Chromium\'s test tone; the check is that audio packets flow both ways, not what they sound like.',
      'Credentials are fetched when a call starts or is joined; a call that runs longer than their 4-hour life keeps its connection, but a peer joining after that would use the next fetch.',
    ],
    scanned: { responses: scanned.responses, bytes: scanned.bytes, withToken: scanned.withToken },
    checks, videos, pageErrors, consoleErrors,
  }, null, 2));
  await writeFile(statePath, JSON.stringify(state, null, 2));
}

// ---- The caption bar ----------------------------------------------------------------------------------------------
const paintCaption = ({ text, small }) => {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:2147483647;max-width:92vw;'
      + 'padding:8px 16px;border-radius:10px;background:rgba(17,24,39,.94);color:#fff;pointer-events:none;text-align:center;'
      + 'font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-weight:600;line-height:1.3;box-shadow:0 4px 14px rgba(0,0,0,.35)';
    document.body.appendChild(bar);
  }
  bar.style.fontSize = small ? '12px' : '17px';
  bar.style.visibility = 'visible';
  bar.textContent = text;
};
async function setCaption(handle, text) {
  if (!handle?.video || handle.page.isClosed()) return;
  handle.caption = text;
  await handle.page.evaluate(paintCaption, { text, small: handle.phone }).catch(() => {});
}
const showCaption = (page, visible) => page.evaluate((shown) => {
  const bar = document.getElementById('evidence-caption');
  if (bar) bar.style.visibility = shown ? 'visible' : 'hidden';
}, visible).catch(() => {});

let current = null;
const recordedPages = new WeakSet();
async function shot(page, name) {
  state.shots += 1;
  const file = `${String(state.shots).padStart(2, '0')}-${phase}-${name}.png`;
  if (recordedPages.has(page)) await sleep(SHOT_HOLD_MS);
  await showCaption(page, false);
  await page.screenshot({ path: path.join(output, file), fullPage: true });
  await showCaption(page, true);
  current?.screenshots.push(file);
  return file;
}

/** One asserted step. Records pass or fail and never throws; `also` are other recorded people shown the caption. */
async function check(area, title, handle, run, also = []) {
  const entry = { id: checks.length + 1, phase, area, title, status: 'pass', screenshots: [] };
  const page = handle?.page ?? null;
  current = entry;
  const started = Date.now();
  try {
    if (Date.now() > deadline) throw new Error('Not run: the time budget of this phase was used up');
    for (const shown of [handle, ...also]) {
      if (!shown?.video) continue;
      shown.step += 1;
      await setCaption(shown, `${shown.step}. ${title}`);
    }
    const detail = await run();
    if (typeof detail === 'string' && detail) entry.detail = detail;
    if (handle?.video || also.some((shown) => shown?.video)) await sleep(HOLD_MS);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error).slice(0, 1500);
    const stem = path.join(output, 'failures', `${String(entry.id).padStart(2, '0')}-${slug(title)}`);
    for (const [index, shown] of [handle, ...also].filter(Boolean).entries()) {
      try {
        if (shown.page.isClosed()) continue;
        await shown.page.screenshot({ path: `${stem}-${index}.png`, fullPage: true });
        const text = await shown.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '[no body text]');
        await writeFile(`${stem}-${index}.txt`, `URL: ${shown.page.url()}\nERROR: ${entry.error}\n\n${text.slice(0, 8_000)}`);
      } catch { /* the failure itself is already recorded */ }
    }
  }
  entry.ms = Date.now() - started;
  current = null;
  checks.push(entry);
  await writeSummary();
  console.log(`${entry.status === 'pass' ? 'PASS' : 'FAIL'} [${area}] ${title}${entry.error ? ` :: ${entry.error.split('\n')[0]}` : ''}`);
  return entry.status === 'pass';
}

// ---- Browsers ------------------------------------------------------------------------------------------------------
const MEDIA_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const slowBrowser = await chromium.launch({ headless: true, slowMo: SLOW_MO, args: MEDIA_ARGS });
const fastBrowser = await chromium.launch({ headless: true, args: MEDIA_ARGS });
const open = [];

/**
 * Before any page script: remember every RTCPeerConnection the app makes (with the server addresses it was given,
 * never their credentials), and on a strict network force each one to relay only.
 */
const watchPeers = ({ strict }) => {
  const Native = window.RTCPeerConnection;
  if (!Native || window.__evidencePeers) return;
  window.__evidencePeers = [];
  class Watched extends Native {
    constructor(config = {}, ...rest) {
      const given = { ...(config || {}) };
      if (strict) given.iceTransportPolicy = 'relay';
      super(given, ...rest);
      const servers = (given.iceServers || []).map((server) => ({
        urls: [].concat(server.urls || []),
        hasUsername: typeof server.username === 'string' && server.username.length > 0,
        hasCredential: typeof server.credential === 'string' && server.credential.length > 0,
      }));
      window.__evidencePeers.push({ pc: this, servers, policy: given.iceTransportPolicy || 'all' });
    }
  }
  window.RTCPeerConnection = Watched;
};

async function openContext(name, { video = false, phone = false, theme = 'light', strict = false } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await (video ? slowBrowser : fastBrowser).newContext({
    viewport,
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(video ? { recordVideo: { dir: path.join(output, 'videos-raw', name), size: phone ? viewport : { width: 1080, height: 675 } } } : {}),
    colorScheme: theme,
  });
  await context.grantPermissions(['microphone', 'camera'], { origin: base });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage unavailable */ } }, theme);
  await context.addInitScript(watchPeers, { strict });
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { name, context, page, video, phone, step: 0, caption: '', openedAt: Date.now() };
  page.on('pageerror', (error) => pageErrors.push({ context: name, phase, message: String(error.message).slice(0, 400) }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const where = message.location()?.url ? ` (${String(message.location().url).split('?')[0].slice(-80)})` : '';
    recordConsoleError(name, `${message.text()}${where}`, page.url());
  });
  page.on('response', async (response) => {
    const url = response.url();
    if (url.startsWith(apiBase)) {
      const body = await response.text().catch(() => '');
      scanned.responses += 1;
      scanned.bytes += body.length;
      if (turnToken && (body.includes(turnToken) || JSON.stringify(await response.allHeaders().catch(() => ({}))).includes(turnToken))) {
        scanned.withToken.push(`${response.request().method()} ${url.split('?')[0].replace(apiBase, '')}`);
      }
    }
    if (response.status() < 400) return;
    const line = `${phase} ${name} HTTP ${response.status()} ${response.request().method()} ${url.split('?')[0]}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) pageErrors.push({ context: name, phase, message: line.trim().slice(0, 400) });
  });
  if (video) {
    recordedPages.add(page);
    page.on('domcontentloaded', () => {
      if (!handle.caption) return;
      page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 8_000 })
        .catch(() => {})
        .then(() => page.evaluate(paintCaption, { text: handle.caption, small: handle.phone }))
        .catch(() => {});
    });
  }
  open.push(handle);
  return handle;
}

async function videoSeconds(file, wallSeconds) {
  const candidates = ['ffmpeg'];
  try {
    const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
    for (const entry of await readdir(cache)) if (entry.startsWith('ffmpeg')) candidates.push(path.join(cache, entry, 'ffmpeg-linux'));
  } catch { /* no Playwright cache here */ }
  for (const binary of candidates) {
    const stderr = await new Promise((resolve) => {
      execFile(binary, ['-hide_banner', '-i', file, '-f', 'null', '-'], { timeout: 90_000 }, (error, _stdout, text) => resolve(error ? '' : String(text)));
    });
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    const last = times[times.length - 1];
    if (last) return { seconds: Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 10) / 10, lengthFrom: 'the file, decoded with ffmpeg' };
  }
  return { seconds: Math.round(wallSeconds * 10) / 10, lengthFrom: 'the time the recorded context was open' };
}

async function closeContext(handle) {
  const index = open.indexOf(handle);
  if (index >= 0) open.splice(index, 1);
  const recording = handle.video ? handle.page.video() : null;
  const wallSeconds = (Date.now() - handle.openedAt) / 1000;
  await handle.context.close().catch(() => {});
  if (!recording) return;
  const file = path.join('videos', `${handle.name}.webm`);
  try {
    await recording.saveAs(path.join(output, file));
    const { size } = await stat(path.join(output, file));
    videos.push({ file, phase, steps: handle.step, bytes: size, megabytes: Math.round(size / 104_857.6) / 10, ...(await videoSeconds(path.join(output, file), wallSeconds)) });
  } catch (error) {
    videos.push({ file, phase, error: String(error?.message ?? error).slice(0, 200) });
  }
}

async function signIn(page, person) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 150_000 });
}

/** GET /api/huddles/ice-servers from the page, as the signed-in person (or with `token` in place of theirs). */
const iceAnswer = (page, token) => page.evaluate(async ({ root, given }) => {
  const stored = localStorage.getItem('deft-access-token');
  const bearer = given === undefined ? stored : given;
  const response = await fetch(`${root}/api/huddles/ice-servers`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  let json = null;
  try { json = await response.json(); } catch { /* no JSON body */ }
  return { status: response.status, cacheControl: response.headers.get('cache-control'), json };
}, { root: apiBase, given: token });

/** What each open peer connection is doing, from the browser's own statistics. Never holds a credential. */
const peerStats = (page) => page.evaluate(async () => {
  const out = [];
  for (const { pc, servers, policy } of window.__evidencePeers || []) {
    if (pc.connectionState === 'closed') continue;
    const stats = await pc.getStats();
    const byId = new Map();
    let pairId = null;
    stats.forEach((s) => { byId.set(s.id, s); if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId; });
    if (!pairId) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pairId = s.id; });
    const pair = pairId ? byId.get(pairId) : null;
    const local = pair ? byId.get(pair.localCandidateId) : null;
    const remote = pair ? byId.get(pair.remoteCandidateId) : null;
    let audioIn = 0;
    let audioOut = 0;
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') audioIn += s.packetsReceived || 0;
      if (s.type === 'outbound-rtp' && s.kind === 'audio') audioOut += s.packetsSent || 0;
    });
    out.push({
      state: pc.connectionState, ice: pc.iceConnectionState, policy,
      local: local?.candidateType ?? null, remote: remote?.candidateType ?? null,
      localAddress: local ? `${local.address ?? local.ip}:${local.port} ${local.protocol}${local.relayProtocol ? ` via ${local.relayProtocol}` : ''}` : null,
      audioIn, audioOut, servers,
    });
  }
  return out;
});
const connectedPeers = async (page) => (await peerStats(page)).filter((peer) => peer.state === 'connected');

const chatUrl = () => `${base}/chat?space=${fixture.spaceId}`;
const startButton = (page) => page.getByRole('button', { name: /^Start a huddle in/ }).filter({ visible: true }).first();
const joinButton = (page) => page.getByRole('button', { name: /^Join huddle in/ }).filter({ visible: true }).first();
const leaveButton = (page) => page.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first();
const inHuddle = (page) => page.getByRole('button', { name: /^You are in the huddle in/ }).filter({ visible: true }).first();

async function openChat(handle, person) {
  await signIn(handle.page, person);
  await handle.page.goto(chatUrl(), { waitUntil: 'domcontentloaded' });
  await handle.page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
}

const invitationJoin = (page) => page.getByRole('region', { name: 'Huddle invitations' }).getByRole('button', { name: 'Join', exact: true }).filter({ visible: true }).first();

/**
 * Joins the call as a person would: from the invitation card when it shows (on a phone it covers the room header
 * for a few seconds, then goes), else from the room header's Join button. Returns which one was used.
 */
async function joinCall(handle) {
  const end = Date.now() + 40_000;
  for (;;) {
    for (const [where, button] of [['the invitation card', invitationJoin(handle.page)], ['the room header', joinButton(handle.page)]]) {
      if ((await button.count()) === 0) continue;
      try {
        await button.click({ timeout: 5_000 });
        await until(async () => (await inHuddle(handle.page).count()) > 0, 30_000, `${handle.name} is in the call`);
        return where;
      } catch (error) {
        if (Date.now() > end) throw error;
      }
    }
    if (Date.now() > end) throw new Error(`${handle.name} found no Join button to use (waited 40 s)`);
    await sleep(500);
  }
}

/** Nisha starts a call in #night-shift and Tomas joins it. Returns how Tomas joined. */
async function startAndJoin(nisha, tomas) {
  await until(async () => (await startButton(nisha.page).count()) > 0, 60_000, 'the Huddle button shows for Nisha');
  await startButton(nisha.page).click();
  await until(async () => (await inHuddle(nisha.page).count()) > 0, 30_000, 'Nisha is in the call');
  return joinCall(tomas);
}

/** Leaves as a person would: on a laptop the compact call bar has no Leave, so the call panel is opened first. */
async function leave(handle) {
  if ((await leaveButton(handle.page).count()) === 0) {
    const open = handle.page.getByRole('button', { name: /^(Expand huddle|Open huddle in)/ }).filter({ visible: true }).first();
    if ((await open.count()) > 0) await open.click();
    await until(async () => (await leaveButton(handle.page).count()) > 0, 10_000, `${handle.name} sees Leave`);
  }
  await leaveButton(handle.page).click();
  await until(async () => (await inHuddle(handle.page).count()) === 0, 20_000, `${handle.name} left the call`);
}

/** Both sides connected, with audio packets arriving on each; returns each side's peers. */
async function bothConnected(nisha, tomas, timeout = CONNECT_MS) {
  return until(async () => {
    const a = await connectedPeers(nisha.page);
    const b = await connectedPeers(tomas.page);
    const ok = a.length >= 1 && b.length >= 1 && a.every((p) => p.audioIn > 0) && b.every((p) => p.audioIn > 0);
    return ok ? { nisha: a, tomas: b } : null;
  }, timeout, 'both sides connected with audio arriving');
}

const describe = (peers) => peers.map((p) => `${p.local}->${p.remote} (${p.localAddress}), audio in ${p.audioIn} out ${p.audioOut}`).join('; ');

async function standinRequests() {
  const response = await fetch(`${standinBase}/__requests`).catch(() => null);
  return response?.ok ? response.json() : null;
}

// ---- Phase stun: no TURN settings ----------------------------------------------------------------------------------
async function phaseStun() {
  const nisha = await openContext('stun-nisha-laptop-light', { video: true });
  const tomas = await openContext('stun-tomas-phone-dark', { video: true, phone: true, theme: 'dark' });
  await check('servers', 'With no TURN settings, the call servers are today\'s public STUN servers, marked never to be stored', nisha, async () => {
    await signIn(nisha.page, fixture.owner);
    const answer = await iceAnswer(nisha.page);
    assert.equal(answer.status, 200);
    assert.equal(answer.cacheControl, 'no-store');
    assert.deepEqual(answer.json, { ice_servers: DEFAULT_STUN });
    return `200 no-store ${JSON.stringify(answer.json)}`;
  });
  await check('servers', 'No sign-in, a bad token, or a removed member (Ivo Marsh) gets no call servers', nisha, async () => {
    const none = await iceAnswer(nisha.page, null);
    const bad = await iceAnswer(nisha.page, 'not-a-token');
    const removed = await iceAnswer(nisha.page, fixture.removedToken);
    assert.equal(none.status, 401);
    assert.equal(bad.status, 401);
    assert.ok([401, 403].includes(removed.status), `a removed member answered ${removed.status}`);
    return `no sign-in ${none.status}, bad token ${bad.status}, removed member ${removed.status}`;
  });
  await check('call', 'Nisha (laptop) and Tomas, a guest (phone, dark), open #night-shift', nisha, async () => {
    await nisha.page.goto(chatUrl(), { waitUntil: 'domcontentloaded' });
    await openChat(tomas, fixture.guest);
    await shot(tomas.page, 'guest-phone-dark-chat');
  }, [tomas]);
  await check('call', 'A normal call connects directly, with the STUN servers from the API', nisha, async () => {
    const joinedFrom = await startAndJoin(nisha, tomas);
    const peers = await bothConnected(nisha, tomas);
    for (const peer of [...peers.nisha, ...peers.tomas]) {
      assert.equal(peer.policy, 'all');
      assert.notEqual(peer.local, 'relay', 'a direct call does not use a relay');
      assert.deepEqual(peer.servers.map((s) => s.urls), DEFAULT_STUN.map((s) => s.urls));
    }
    await shot(nisha.page, 'direct-call-laptop');
    await shot(tomas.page, 'direct-call-phone-dark');
    return `Tomas joined from ${joinedFrom}. Nisha: ${describe(peers.nisha)} | Tomas: ${describe(peers.tomas)}`;
  }, [tomas]);
  await check('call', 'Both leave the call', nisha, async () => {
    await leave(tomas);
    await leave(nisha);
    // Hold the ended call on screen, so each recording of this short phase passes the video length check.
    await sleep(STUN_END_HOLD_MS);
  }, [tomas]);
  await closeContext(tomas);
  await closeContext(nisha);

  // The same call on a strict network, with no relay to fall back on.
  const strictNisha = await openContext('stun-strict-nisha', { strict: true });
  const strictTomas = await openContext('stun-strict-tomas', { strict: true, phone: true, theme: 'dark' });
  await check('strict', `On a strict network with no relay set up, the call cannot connect (watched for ${STRICT_WAIT_MS / 1000} s)`, strictNisha, async () => {
    await openChat(strictNisha, fixture.owner);
    await openChat(strictTomas, fixture.guest);
    await startAndJoin(strictNisha, strictTomas);
    const end = Date.now() + STRICT_WAIT_MS;
    let seen = [];
    let peak = 0;
    const states = new Set();
    // A peer that fails may be closed and dropped by the app, so count the most seen at once.
    while (Date.now() < end) {
      const now = [...await peerStats(strictNisha.page), ...await peerStats(strictTomas.page)];
      assert.equal(now.filter((peer) => peer.state === 'connected').length, 0, 'a peer connected with no relay available');
      assert.ok(now.every((peer) => peer.policy === 'relay'));
      for (const peer of now) states.add(`${peer.state}/${peer.ice}`);
      if (now.length > 0) seen = now;
      peak = Math.max(peak, now.length);
      await sleep(1_000);
    }
    assert.ok(peak >= 2, `peers were made on both sides (at most ${peak} at once)`);
    await shot(strictNisha.page, 'strict-no-relay-laptop');
    await shot(strictTomas.page, 'strict-no-relay-phone-dark');
    await leave(strictTomas).catch(() => {});
    await leave(strictNisha).catch(() => {});
    return `${peak} peers at most, none connected in ${STRICT_WAIT_MS / 1000} s; states seen: ${[...states].join(', ')}; last: ${seen.map((peer) => `${peer.state}/${peer.ice}`).join(', ')}`;
  }, [strictTomas]);
  await closeContext(strictTomas);
  await closeContext(strictNisha);

  await check('servers', 'With no TURN settings, nothing asked the Cloudflare stand-in for credentials', null, async () => {
    const requests = await standinRequests();
    assert.ok(Array.isArray(requests), 'the stand-in answered');
    assert.equal(requests.length, 0);
    return '0 requests';
  });
}

// ---- Phase relay: TURN settings, the stand-in and coturn -----------------------------------------------------------
async function phaseRelay() {
  assert.ok(turnToken.length >= 16 && turnHost, 'EVIDENCE_TURN_TOKEN and TURN_HOST are set for this phase');
  const nisha = await openContext('relay-nisha-laptop-light', { video: true, strict: true });
  const tomas = await openContext('relay-tomas-phone-dark', { video: true, strict: true, phone: true, theme: 'dark' });
  await check('servers', 'With TURN settings, the call servers include the relay with short-lived credentials, and no token', nisha, async () => {
    await signIn(nisha.page, fixture.owner);
    const answer = await iceAnswer(nisha.page);
    assert.equal(answer.status, 200);
    assert.equal(answer.cacheControl, 'no-store');
    const servers = answer.json?.ice_servers ?? [];
    const relay = servers.find((s) => s.urls.some((u) => u.startsWith('turn:')));
    assert.ok(relay, 'a turn: server is listed');
    assert.ok(relay.urls.every((u) => u.includes(turnHost)), 'the relay is the CI coturn');
    assert.ok(relay.username && relay.credential, 'the relay has a username and credential');
    assert.ok(!JSON.stringify(answer.json).includes(turnToken), 'the answer holds no token');
    return `200 no-store, ${servers.length} entries: ${servers.map((s) => `${s.urls.join(' ')}${s.username ? ' (with credentials)' : ''}`).join(' | ')}`;
  });
  await check('servers', 'No sign-in, a bad token, or a removed member (Ivo Marsh) still gets no call servers', nisha, async () => {
    const none = await iceAnswer(nisha.page, null);
    const bad = await iceAnswer(nisha.page, 'not-a-token');
    const removed = await iceAnswer(nisha.page, fixture.removedToken);
    assert.equal(none.status, 401);
    assert.equal(bad.status, 401);
    assert.ok([401, 403].includes(removed.status), `a removed member answered ${removed.status}`);
    for (const answer of [none, bad, removed]) assert.ok(!JSON.stringify(answer.json ?? '').includes(turnHost), 'a refusal lists no server');
    return `no sign-in ${none.status}, bad token ${bad.status}, removed member ${removed.status}`;
  });
  await check('call', 'On a strict network (relay only), Nisha (laptop) and Tomas, a guest (phone, dark), open #night-shift', nisha, async () => {
    await nisha.page.goto(chatUrl(), { waitUntil: 'domcontentloaded' });
    await openChat(tomas, fixture.guest);
  }, [tomas]);
  await check('call', 'The strict-network call connects through the relay, with audio both ways', nisha, async () => {
    const joinedFrom = await startAndJoin(nisha, tomas);
    const peers = await bothConnected(nisha, tomas);
    for (const peer of [...peers.nisha, ...peers.tomas]) {
      assert.equal(peer.policy, 'relay');
      assert.equal(peer.local, 'relay', 'this side sends through the relay');
      assert.equal(peer.remote, 'relay', 'the other side is reached through the relay');
      assert.ok(peer.servers.some((s) => s.urls.some((u) => u.startsWith(`turn:${turnHost}`)) && s.hasUsername && s.hasCredential), 'the peer was given the relay from the API');
      assert.ok(peer.audioIn > 0 && peer.audioOut > 0);
    }
    await shot(nisha.page, 'relay-call-laptop');
    await shot(tomas.page, 'relay-call-phone-dark');
    return `Tomas joined from ${joinedFrom}. Nisha: ${describe(peers.nisha)} | Tomas: ${describe(peers.tomas)}`;
  }, [tomas]);
  await check('call', 'The call keeps flowing: audio packets keep arriving on both sides for 6 s', nisha, async () => {
    const before = { nisha: await connectedPeers(nisha.page), tomas: await connectedPeers(tomas.page) };
    await sleep(6_000);
    const after = { nisha: await connectedPeers(nisha.page), tomas: await connectedPeers(tomas.page) };
    const sum = (peers) => peers.reduce((total, peer) => total + peer.audioIn, 0);
    assert.ok(sum(after.nisha) > sum(before.nisha), 'Nisha keeps receiving audio');
    assert.ok(sum(after.tomas) > sum(before.tomas), 'Tomas keeps receiving audio');
    return `Nisha ${sum(before.nisha)} -> ${sum(after.nisha)} packets, Tomas ${sum(before.tomas)} -> ${sum(after.tomas)} packets`;
  }, [tomas]);
  await check('call', 'Tomas leaves and joins again: the new connection goes through the relay too', tomas, async () => {
    await leave(tomas);
    const joinedFrom = await joinCall(tomas);
    const peers = await bothConnected(nisha, tomas);
    for (const peer of [...peers.nisha, ...peers.tomas]) assert.equal(peer.local, 'relay');
    await shot(tomas.page, 'relay-rejoin-phone-dark');
    return `Tomas joined again from ${joinedFrom}. Nisha: ${describe(peers.nisha)} | Tomas: ${describe(peers.tomas)}`;
  }, [nisha]);
  await check('call', 'Both leave the call', nisha, async () => {
    await leave(tomas);
    await leave(nisha);
    await shot(nisha.page, 'relay-call-ended-laptop');
  }, [tomas]);
  await closeContext(tomas);
  await closeContext(nisha);

  await check('servers', 'The Cloudflare stand-in was asked once, with the token and a ttl, for every call and check above (the 10-minute cache)', null, async () => {
    const requests = await standinRequests();
    assert.ok(Array.isArray(requests), 'the stand-in answered');
    assert.equal(requests.length, 1, JSON.stringify(requests));
    assert.equal(requests[0].method, 'POST');
    assert.match(requests[0].path, /^\/v1\/turn\/keys\/[A-Za-z0-9_-]+\/credentials\/generate-ice-servers$/);
    assert.equal(requests[0].tokenMatched, true);
    assert.ok(requests[0].ttl > 600, `ttl ${requests[0].ttl} outlives the 10-minute cache`);
    return `${requests.length} request: ${requests[0].method} ${requests[0].path}, token matched, ttl ${requests[0].ttl}`;
  });
  await check('secret', 'The token is in no answer the browsers saw, no log, and no file of this pack', null, async () => {
    assert.ok(scanned.responses > 20, `answers scanned: ${scanned.responses}`);
    assert.deepEqual(scanned.withToken, []);
    const found = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { await walk(full); continue; }
        if (/\.(png|webm)$/.test(entry.name)) continue;
        if ((await readFile(full, 'utf8')).includes(turnToken)) found.push(path.relative(output, full));
      }
    };
    await walk(output);
    assert.deepEqual(found, []);
    return `${scanned.responses} API answers (${Math.round(scanned.bytes / 1024)} KB) and every log and file in the pack scanned`;
  });
}

try {
  if (phase === 'stun') await phaseStun();
  else await phaseRelay();
} catch (error) {
  await check('run', `the ${phase} phase ran to its end`, null, () => { throw error; });
} finally {
  for (const handle of [...open]) await closeContext(handle);
  await slowBrowser.close().catch(() => {});
  await fastBrowser.close().catch(() => {});
  await rm(path.join(output, 'videos-raw'), { recursive: true, force: true }).catch(() => {});
}

await check('run', `videos of the ${phase} phase: each is at least ${MIN_VIDEO_SECONDS} s long and under 10 MB`, null, async () => {
  const mine = videos.filter((video) => video.phase === phase);
  assert(mine.length > 0, 'no video was recorded');
  const wrong = [];
  for (const video of mine) {
    if (video.error) wrong.push(`${video.file} was not saved: ${video.error}`);
    else if (!(video.bytes > 0 && video.bytes < 10 * 1024 * 1024)) wrong.push(`${video.file} is ${video.megabytes} MB`);
    else if (!(video.seconds >= MIN_VIDEO_SECONDS)) wrong.push(`${video.file} is only ${video.seconds} s long`);
  }
  assert.equal(wrong.length, 0, wrong.join('; '));
  return mine.map((video) => `${video.file} ${video.seconds} s, ${video.megabytes} MB, ${video.steps} steps`).join('; ');
});
await check('run', `no page error and no 5xx answer in the ${phase} phase`, null, async () => {
  const mine = pageErrors.filter((entry) => entry.phase === phase);
  assert.equal(mine.length, 0, mine.slice(0, 5).map((entry) => `${entry.context}: ${entry.message}`).join(' | '));
});
await check('run', `no console error in the ${phase} phase, other than the allowed ones`, null, async () => {
  const mine = consoleErrors.filter((entry) => entry.phase === phase);
  const unknown = mine.filter((entry) => !entry.allowed);
  assert.equal(unknown.length, 0, unknown.slice(0, 6).map((entry) => `${entry.context} on ${entry.page}: ${entry.text.slice(0, 260)} (x${entry.count})`).join(' | '));
  const allowed = mine.reduce((sum, entry) => sum + entry.count, 0);
  return `${allowed} console error${allowed === 1 ? '' : 's'}, all of an allowed kind (the reasons are in summary.json, consoleErrors)`;
});
await writeSummary();
const failed = checks.filter((entry) => entry.phase === phase && entry.status === 'fail');
console.log(`${phase} phase: ${checks.filter((entry) => entry.phase === phase).length} checks, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
