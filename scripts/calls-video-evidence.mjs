// Evidence pack for #791: video calls for 2 to 4 people, "Connecting…" / "Can't connect" in place of a running
// timer, and Leave on the laptop call bar. CI only (see .github/workflows/calls-video-evidence.yml).
//
// Real browsers (Chromium, with a fake camera and microphone) in one real call, against a real API and a disposable
// database, with no TURN relay set up (as on every self-hosted Deft today):
//   video          Nisha (laptop, light), Tomas, a guest (phone, dark) and Priya (laptop, dark): the call says
//                  Connecting… until it connects; the laptop call bar has Leave; the camera's errors read plainly;
//                  cameras go on, are seen and received by the others, go off (the camera stops), and come back;
//                  a third person joins and sees both cameras; Nisha leaves from the laptop call bar.
//   cant-connect   the same people on a strict network (the browsers forced to relay only, with no relay to use):
//                  the call says Connecting…, then Can't connect with a plain reason, never a running timer, and
//                  Leave works.
//
// The call's status line is recorded inside each page by a MutationObserver, so a state that lasts only a moment is
// still seen. Camera errors are made by refusing getUserMedia for video with the named error, before the app sees it.
//
// Writes NN-name.png screenshots, videos/*.webm (one per recorded person, with a caption bar naming each step),
// summary.json (every check, pass or fail) and failures/*. Every person and company is made up.
import { readFile, mkdir, writeFile, stat, rm, appendFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const budgetMs = Number(process.env.DEFT_EVIDENCE_BUDGET_MS ?? 20 * 60_000);
const deadline = Date.now() + budgetMs;
const SLOW_MO = 250;
const HOLD_MS = 1_500;
const SHOT_HOLD_MS = 1_000;
const MIN_VIDEO_SECONDS = 30;
const CONNECT_MS = 45_000;
const VIDEO_MS = 30_000;
// The app gives up after 20 s; this leaves room for a slow CI machine.
const CANT_CONNECT_MS = 40_000;

await mkdir(path.join(output, 'videos'), { recursive: true });
await mkdir(path.join(output, 'failures'), { recursive: true });
const summaryPath = path.join(output, 'summary.json');
const httpLog = path.join(output, 'http-4xx-5xx.log');
const checks = [];
const videos = [];
const pageErrors = [];
const consoleErrors = [];
let shots = 0;
let part = 'video';

const CONSOLE_ALLOWED = [
  {
    pattern: /Failed to load resource: the server responded with a status of 401\b/,
    reason: 'An expired sign-in token being renewed.',
  },
];
function recordConsoleError(context, text, url) {
  const clean = String(text).replace(/\s+/g, ' ').slice(0, 600);
  const known = consoleErrors.find((entry) => entry.context === context && entry.text === clean);
  if (known) { known.count += 1; return; }
  const allowed = CONSOLE_ALLOWED.find((entry) => entry.pattern.test(clean));
  consoleErrors.push({ part, context, text: clean, page: String(url).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id'), count: 1, allowed: allowed?.reason ?? null });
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
    feature: 'calls-video-791',
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    settings: 'No TURN relay set up (CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN unset): the call servers are the public STUN servers.',
    totals: { checks: checks.length, passed: checks.length - failed, failed },
    allPassed: failed === 0 && checks.length > 0,
    knownLimits: [
      'The camera is Chromium\'s fake camera (a moving test pattern) and the microphone its test tone; the checks are that video plays and packets flow, not what they show.',
      'All browsers run on one CI machine; a strict network is made by forcing the browsers to relay only (iceTransportPolicy relay), not by a firewall.',
      'The 4-person video limit is covered by unit tests (huddle-call.test.ts, huddle-overlay.test.tsx), not by a five-browser call here.',
      'Camera errors are made by refusing getUserMedia with the named error in the page, as a browser does when the camera is blocked or missing.',
    ],
    checks, videos, pageErrors, consoleErrors,
  }, null, 2));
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
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${name}.png`;
  if (recordedPages.has(page)) await sleep(SHOT_HOLD_MS);
  await showCaption(page, false);
  await page.screenshot({ path: path.join(output, file), fullPage: true });
  await showCaption(page, true);
  current?.screenshots.push(file);
  return file;
}

/** One asserted step. Records pass or fail and never throws; `also` are other recorded people shown the caption. */
async function check(area, title, handle, run, also = []) {
  const entry = { id: checks.length + 1, part, area, title, status: 'pass', screenshots: [] };
  current = entry;
  const started = Date.now();
  try {
    if (Date.now() > deadline) throw new Error('Not run: the time budget was used up');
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
        const seen = await statusSeen(shown.page).catch(() => []);
        await writeFile(`${stem}-${index}.txt`, `URL: ${shown.page.url()}\nERROR: ${entry.error}\nSTATUS SEEN: ${JSON.stringify(seen)}\n\n${text.slice(0, 8_000)}`);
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

// ---- What each page is made to record, before any of its own scripts run ---------------------------------------------
const MEDIA_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const slowBrowser = await chromium.launch({ headless: true, slowMo: SLOW_MO, args: MEDIA_ARGS });
const fastBrowser = await chromium.launch({ headless: true, args: MEDIA_ARGS });
const open = [];

/** Every RTCPeerConnection the app makes; on a strict network each is forced to relay only. */
const watchPeers = ({ strict }) => {
  const Native = window.RTCPeerConnection;
  if (!Native || window.__evidencePeers) return;
  window.__evidencePeers = [];
  class Watched extends Native {
    constructor(config = {}, ...rest) {
      const given = { ...(config || {}) };
      if (strict) given.iceTransportPolicy = 'relay';
      super(given, ...rest);
      window.__evidencePeers.push({ pc: this, policy: given.iceTransportPolicy || 'all' });
    }
  }
  window.RTCPeerConnection = Watched;
};

/**
 * Every microphone and camera track the app is given, so the pack can see a camera stop; and a switch,
 * window.__refuseCamera = '<DOMException name>', that refuses the next camera request as a browser would.
 */
const watchMedia = () => {
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia || window.__evidenceTracks) return;
  window.__evidenceTracks = [];
  const original = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    if (constraints?.video && window.__refuseCamera) {
      const name = window.__refuseCamera;
      window.__refuseCamera = null;
      throw new DOMException('Refused for the evidence pack', name);
    }
    const stream = await original(constraints);
    for (const track of stream.getTracks()) window.__evidenceTracks.push(track);
    return stream;
  };
};

/** The call's status line(s) as the person sees them, each change kept in order with the time. */
const watchStatus = () => {
  if (window.__statusSeen) return;
  window.__statusSeen = [];
  const read = () => {
    const texts = [...document.querySelectorAll('[data-huddle-view] [role="status"]')]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => (el.textContent || '').trim());
    const text = [...new Set(texts)].join(' | ');
    if (!text) return;
    const norm = text.replace(/\d+:\d\d/g, 'm:ss');
    const last = window.__statusSeen[window.__statusSeen.length - 1];
    if (!last || last.norm !== norm) window.__statusSeen.push({ text, norm, at: Date.now() });
  };
  const start = () => new MutationObserver(read).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start);
};
const statusSeen = (page) => page.evaluate(() => (window.__statusSeen || []).map((entry) => entry.norm));
const clearStatusSeen = (page) => page.evaluate(() => { window.__statusSeen = []; });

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
  await context.addInitScript(watchMedia);
  await context.addInitScript(watchStatus);
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { name, context, page, video, phone, step: 0, caption: '', openedAt: Date.now() };
  page.on('pageerror', (error) => pageErrors.push({ context: name, part, message: String(error.message).slice(0, 400) }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const where = message.location()?.url ? ` (${String(message.location().url).split('?')[0].slice(-80)})` : '';
    recordConsoleError(name, `${message.text()}${where}`, page.url());
  });
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const line = `${part} ${name} HTTP ${response.status()} ${response.request().method()} ${response.url().split('?')[0]}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) pageErrors.push({ context: name, part, message: line.trim().slice(0, 400) });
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
    videos.push({ file, part, steps: handle.step, bytes: size, megabytes: Math.round(size / 104_857.6) / 10, ...(await videoSeconds(path.join(output, file), wallSeconds)) });
  } catch (error) {
    videos.push({ file, part, error: String(error?.message ?? error).slice(0, 200) });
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

/** What each open peer connection carries, from the browser's own statistics. */
const peerStats = (page) => page.evaluate(async () => {
  const out = [];
  for (const { pc, policy } of window.__evidencePeers || []) {
    if (pc.connectionState === 'closed') continue;
    const stats = await pc.getStats();
    let audioIn = 0;
    let videoIn = 0;
    let videoOut = 0;
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') audioIn += s.packetsReceived || 0;
      if (s.type === 'inbound-rtp' && s.kind === 'video') videoIn += s.framesDecoded || 0;
      if (s.type === 'outbound-rtp' && s.kind === 'video') videoOut += s.framesEncoded || 0;
    });
    out.push({ state: pc.connectionState, ice: pc.iceConnectionState, policy, audioIn, videoIn, videoOut });
  }
  return out;
});
const connectedPeers = async (page) => (await peerStats(page)).filter((peer) => peer.state === 'connected');

/** The page's camera and microphone tracks: how many it was given, and how many are still live. */
const tracks = (page) => page.evaluate(() => {
  const all = window.__evidenceTracks || [];
  const count = (kind, live) => all.filter((t) => t.kind === kind && (live === undefined || (t.readyState === 'live') === live)).length;
  return { video: count('video'), videoLive: count('video', true), audio: count('audio'), audioLive: count('audio', true) };
});

/** A <video> in the call: playing means it has a picture and its time moves on. */
const videoState = (page, selector) => page.evaluate(async (sel) => {
  const el = [...document.querySelectorAll(sel)].find((node) => node.getClientRects().length > 0);
  if (!el) return null;
  const before = el.currentTime;
  await new Promise((resolve) => setTimeout(resolve, 800));
  return { width: el.videoWidth, height: el.videoHeight, ready: el.readyState, moving: el.currentTime > before, transform: el.style.transform || '' };
}, selector);
async function playing(page, selector, label) {
  return until(async () => {
    const state = await videoState(page, selector);
    return state && state.width > 0 && state.moving ? state : null;
  }, VIDEO_MS, `${label} plays`);
}

const chatUrl = () => `${base}/chat?space=${fixture.spaceId}`;
const view = (page, name) => page.locator(`[data-huddle-view="${name}"]`);
const visible = (locator) => locator.filter({ visible: true }).first();
const startButton = (page) => visible(page.getByRole('button', { name: /^Start a huddle in/ }));
const joinButton = (page) => visible(page.getByRole('button', { name: /^Join huddle in/ }));
const inHuddle = (page) => visible(page.getByRole('button', { name: /^You are in the huddle in/ }));
const invitationJoin = (page) => visible(page.getByRole('region', { name: 'Huddle invitations' }).getByRole('button', { name: 'Join', exact: true }));
const errorToast = (page) => visible(page.getByRole('alert').filter({ hasText: /unavailable/ }));
const statusText = (page) => page.evaluate(() => [...document.querySelectorAll('[data-huddle-view] [role="status"]')]
  .filter((el) => el.getClientRects().length > 0).map((el) => (el.textContent || '').trim()).join(' | '));
const peopleLine = (n) => new RegExp(`\\d+:\\d\\d · ${n} ${n === 1 ? 'person' : 'people'}`);

async function openChat(handle, person) {
  await signIn(handle.page, person);
  await handle.page.goto(chatUrl(), { waitUntil: 'domcontentloaded' });
  await handle.page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
}

/** Joins from the invitation card when it shows (on a phone it covers the room header for a moment), else the header. */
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

async function startCall(handle) {
  await until(async () => (await startButton(handle.page).count()) > 0, 60_000, `the Huddle button shows for ${handle.name}`);
  await startButton(handle.page).click();
  await until(async () => (await inHuddle(handle.page).count()) > 0, 30_000, `${handle.name} is in the call`);
}

/** On a phone, the camera button lives in the open call: open it from the call bar if it is not open. */
async function openPhoneCall(handle) {
  if ((await view(handle.page, 'sheet-phone').count()) > 0) return;
  await visible(handle.page.getByRole('button', { name: /^Open huddle in/ })).click();
  await until(async () => (await view(handle.page, 'sheet-phone').count()) > 0, 10_000, `${handle.name}'s call opens`);
}
async function openLaptopPanel(handle) {
  if ((await view(handle.page, 'panel-laptop').count()) > 0) return;
  await view(handle.page, 'compact-laptop').getByRole('button', { name: 'Expand huddle' }).click();
  await until(async () => (await view(handle.page, 'panel-laptop').count()) > 0, 10_000, `${handle.name}'s call panel opens`);
}
const cameraButton = (handle, where, on) => view(handle.page, where).getByRole('button', { name: on ? 'Turn camera off' : 'Turn camera on' });

async function dismissError(page) {
  const dismiss = visible(page.getByRole('button', { name: 'Dismiss huddle error' }));
  if ((await dismiss.count()) > 0) await dismiss.click();
}

/** The status line went Connecting… → the timer with `people`, never showing that head count before it connected. */
function assertConnectingThenTimer(seen, people, who) {
  const connecting = seen.indexOf('Connecting…');
  const timer = seen.findIndex((norm) => norm === `m:ss · ${people} people`);
  assert.ok(connecting >= 0, `${who}'s call said Connecting… (seen: ${seen.join(' → ')})`);
  assert.ok(timer > connecting, `${who}'s call showed the timer with ${people} people only after Connecting… (seen: ${seen.join(' → ')})`);
  assert.ok(!seen.some((norm) => norm.includes("Can't connect")), `${who}'s call never said Can't connect (seen: ${seen.join(' → ')})`);
}

// ---- Part 1: a video call ------------------------------------------------------------------------------------------
async function partVideo() {
  part = 'video';
  const nisha = await openContext('video-nisha-laptop-light', { video: true });
  const tomas = await openContext('video-tomas-phone-dark', { video: true, phone: true, theme: 'dark' });
  const priya = await openContext('video-priya-laptop-dark', { theme: 'dark' });

  await check('call', 'Nisha (laptop), Tomas, a guest (phone, dark) and Priya (laptop, dark) open #night-shift', nisha, async () => {
    await openChat(nisha, fixture.owner);
    await openChat(tomas, fixture.guest);
    await openChat(priya, fixture.member);
  }, [tomas]);

  await check('status', 'Nisha starts a call and Tomas joins: each says Connecting… until it connects, then the timer and "2 people"', nisha, async () => {
    await startCall(nisha);
    const joinedFrom = await joinCall(tomas);
    await until(async () => {
      const a = await connectedPeers(nisha.page);
      const b = await connectedPeers(tomas.page);
      return a.length >= 1 && b.length >= 1 && a.every((p) => p.audioIn > 0) && b.every((p) => p.audioIn > 0);
    }, CONNECT_MS, 'both sides connected with audio arriving');
    await until(async () => peopleLine(2).test(await statusText(nisha.page)) && peopleLine(2).test(await statusText(tomas.page)), 10_000, 'both show the timer with 2 people');
    const seenNisha = await statusSeen(nisha.page);
    const seenTomas = await statusSeen(tomas.page);
    assertConnectingThenTimer(seenNisha, 2, 'Nisha');
    assertConnectingThenTimer(seenTomas, 2, 'Tomas');
    await shot(tomas.page, 'connected-phone-dark');
    return `Tomas joined from ${joinedFrom}. Nisha saw: ${seenNisha.join(' → ')}. Tomas saw: ${seenTomas.join(' → ')}`;
  }, [tomas]);

  await check('leave', 'The laptop call bar has a Leave button without opening the call', nisha, async () => {
    assert.equal(await view(nisha.page, 'panel-laptop').count(), 0, 'the call panel is closed');
    const leaveButton = view(nisha.page, 'compact-laptop').getByRole('button', { name: 'Leave huddle' });
    assert.ok(await leaveButton.isVisible(), 'Leave is on the laptop call bar');
    await shot(nisha.page, 'laptop-call-bar-with-leave');
    return 'Leave is visible on the compact bar; the panel is closed';
  });

  await check('camera', 'A laptop with no camera: Nisha is told plainly, and the call carries on without video', nisha, async () => {
    await nisha.page.evaluate(() => { window.__refuseCamera = 'NotFoundError'; });
    await cameraButton(nisha, 'compact-laptop', false).click();
    const toast = errorToast(nisha.page);
    await until(async () => (await toast.count()) > 0, 10_000, 'an error shows');
    const text = (await toast.innerText()).replace(/\s+/g, ' ');
    assert.match(text, /Camera unavailable/);
    assert.match(text, /No camera was found\. Connect one and try again\./);
    assert.equal(await cameraButton(nisha, 'compact-laptop', false).getAttribute('aria-pressed'), 'false');
    assert.equal((await tracks(nisha.page)).videoLive, 0);
    assert.ok((await connectedPeers(nisha.page)).length >= 1, 'the call is still connected');
    await shot(nisha.page, 'no-camera-error-laptop');
    await dismissError(nisha.page);
    return text;
  });

  await check('camera', 'Tomas blocked the camera on his phone: he is told how to allow it, and the call carries on', tomas, async () => {
    await openPhoneCall(tomas);
    await tomas.page.evaluate(() => { window.__refuseCamera = 'NotAllowedError'; });
    await cameraButton(tomas, 'sheet-phone', false).click();
    const toast = errorToast(tomas.page);
    await until(async () => (await toast.count()) > 0, 10_000, 'an error shows');
    const text = (await toast.innerText()).replace(/\s+/g, ' ');
    assert.match(text, /Camera unavailable/);
    assert.match(text, /Camera access is blocked\. Allow the camera for this site in your browser settings, then try again\./);
    assert.equal((await tracks(tomas.page)).videoLive, 0);
    assert.ok((await connectedPeers(tomas.page)).length >= 1, 'the call is still connected');
    await shot(tomas.page, 'camera-blocked-error-phone-dark');
    await dismissError(tomas.page);
    return text;
  });

  await check('video', 'Nisha turns her camera on from the laptop call bar: the call opens on her mirrored self-view', nisha, async () => {
    await cameraButton(nisha, 'compact-laptop', false).click();
    await until(async () => (await view(nisha.page, 'panel-laptop').count()) > 0, 10_000, 'the call panel opens');
    const self = await playing(nisha.page, '[data-huddle-view="panel-laptop"] video[data-huddle-video="self"]', 'Nisha\'s self-view');
    assert.match(self.transform, /scaleX\(-1\)/, 'the self-view is mirrored');
    assert.equal(await cameraButton(nisha, 'panel-laptop', true).getAttribute('aria-pressed'), 'true');
    assert.equal((await tracks(nisha.page)).videoLive, 1);
    await shot(nisha.page, 'self-view-laptop');
    return `self-view ${self.width}×${self.height}, mirrored`;
  }, [tomas]);

  await check('video', 'Tomas sees Nisha\'s video on his phone, and his phone is receiving it', tomas, async () => {
    const remote = await playing(tomas.page, `[data-huddle-view="sheet-phone"] video[data-huddle-video="${fixture.owner.id}"]`, 'Nisha\'s video on Tomas\'s phone');
    assert.ok(await visible(tomas.page.getByRole('group', { name: 'Nisha Rao, camera on' })).isVisible());
    const frames = await until(async () => {
      const peers = await connectedPeers(tomas.page);
      const total = peers.reduce((sum, peer) => sum + peer.videoIn, 0);
      return total > 0 ? total : null;
    }, 15_000, 'video frames are decoded on Tomas\'s phone');
    await shot(tomas.page, 'sees-nisha-video-phone-dark');
    return `Nisha's video ${remote.width}×${remote.height}, not mirrored (${remote.transform || 'no transform'}), ${frames} frames decoded`;
  }, [nisha]);

  await check('video', 'Tomas turns his camera on: each sees the other\'s video', tomas, async () => {
    await cameraButton(tomas, 'sheet-phone', false).click();
    const self = await playing(tomas.page, '[data-huddle-view="sheet-phone"] video[data-huddle-video="self"]', 'Tomas\'s self-view');
    const remote = await playing(nisha.page, `[data-huddle-view="panel-laptop"] video[data-huddle-video="${fixture.guest.id}"]`, 'Tomas\'s video on Nisha\'s laptop');
    assert.ok(await visible(nisha.page.getByRole('group', { name: /^Tomas Berg, camera on/ })).isVisible());
    await shot(nisha.page, 'two-cameras-laptop');
    await shot(tomas.page, 'two-cameras-phone-dark');
    return `Tomas's self-view ${self.width}×${self.height}; Nisha sees Tomas at ${remote.width}×${remote.height}`;
  }, [nisha]);

  await check('video', 'Priya (laptop, dark) joins as the third person: she sees both cameras, and the others see her without one', nisha, async () => {
    const joinedFrom = await joinCall(priya);
    await openLaptopPanel(priya);
    const fromNisha = await playing(priya.page, `[data-huddle-view="panel-laptop"] video[data-huddle-video="${fixture.owner.id}"]`, 'Nisha\'s video on Priya\'s laptop');
    const fromTomas = await playing(priya.page, `[data-huddle-view="panel-laptop"] video[data-huddle-video="${fixture.guest.id}"]`, 'Tomas\'s video on Priya\'s laptop');
    for (const handle of [nisha, tomas]) {
      await until(async () => (await visible(handle.page.getByRole('group', { name: /^Priya Shah, camera off/ })).count()) > 0, 20_000, `${handle.name} sees Priya's tile`);
      await until(async () => peopleLine(3).test(await statusText(handle.page)), 30_000, `${handle.name}'s call says 3 people`);
    }
    await shot(priya.page, 'third-person-sees-both-laptop-dark');
    await shot(nisha.page, 'three-people-laptop');
    await shot(tomas.page, 'three-people-phone-dark');
    return `Priya joined from ${joinedFrom}; she sees Nisha ${fromNisha.width}×${fromNisha.height} and Tomas ${fromTomas.width}×${fromTomas.height}`;
  }, [tomas]);

  await check('video', 'Nisha turns her camera off: the camera stops, the others see her avatar again, and the call carries on', nisha, async () => {
    await cameraButton(nisha, 'panel-laptop', true).click();
    await until(async () => (await tracks(nisha.page)).videoLive === 0, 10_000, 'Nisha\'s camera track has stopped');
    assert.equal(await view(nisha.page, 'panel-laptop').locator('video[data-huddle-video="self"]').count(), 0, 'no self-view');
    for (const handle of [tomas, priya]) {
      await until(async () => (await visible(handle.page.getByRole('group', { name: /^Nisha Rao, camera off/ })).count()) > 0, 20_000, `${handle.name} sees Nisha's camera as off`);
      assert.equal(await handle.page.locator(`video[data-huddle-video="${fixture.owner.id}"]`).count(), 0, `no video of Nisha for ${handle.name}`);
    }
    assert.ok((await connectedPeers(nisha.page)).length >= 2, 'Nisha is still connected to both');
    await shot(tomas.page, 'nisha-camera-off-phone-dark');
    const t = await tracks(nisha.page);
    return `Nisha's camera tracks: ${t.video} given, ${t.videoLive} live; microphone still live: ${t.audioLive}`;
  }, [tomas]);

  await check('video', 'Nisha turns her camera on again: Tomas and Priya see it again', nisha, async () => {
    await cameraButton(nisha, 'panel-laptop', false).click();
    await playing(nisha.page, '[data-huddle-view="panel-laptop"] video[data-huddle-video="self"]', 'Nisha\'s self-view');
    const onPhone = await playing(tomas.page, `[data-huddle-view="sheet-phone"] video[data-huddle-video="${fixture.owner.id}"]`, 'Nisha\'s video on Tomas\'s phone');
    const onLaptop = await playing(priya.page, `[data-huddle-view="panel-laptop"] video[data-huddle-video="${fixture.owner.id}"]`, 'Nisha\'s video on Priya\'s laptop');
    await shot(nisha.page, 'camera-back-on-laptop');
    return `Tomas sees ${onPhone.width}×${onPhone.height}, Priya sees ${onLaptop.width}×${onLaptop.height}`;
  }, [tomas]);

  await check('leave', 'Nisha closes the panel and leaves from the laptop call bar: her camera and microphone stop', nisha, async () => {
    await view(nisha.page, 'compact-laptop').getByRole('button', { name: 'Minimize huddle' }).click();
    await until(async () => (await view(nisha.page, 'panel-laptop').count()) === 0, 10_000, 'the panel is closed');
    await view(nisha.page, 'compact-laptop').getByRole('button', { name: 'Leave huddle' }).click();
    await until(async () => (await inHuddle(nisha.page).count()) === 0, 20_000, 'Nisha left the call');
    const t = await until(async () => { const now = await tracks(nisha.page); return now.videoLive === 0 && now.audioLive === 0 ? now : null; }, 10_000, 'every track Nisha used has stopped');
    for (const handle of [tomas, priya]) {
      await until(async () => peopleLine(2).test(await statusText(handle.page)), 20_000, `${handle.name}'s call says 2 people`);
    }
    await shot(tomas.page, 'after-nisha-left-phone-dark');
    return `Nisha used ${t.video} camera and ${t.audio} microphone tracks; none is live`;
  }, [tomas]);

  await check('leave', 'Tomas and Priya leave: their cameras and microphones stop', tomas, async () => {
    await visible(tomas.page.getByRole('button', { name: 'Leave huddle' })).click();
    await until(async () => (await inHuddle(tomas.page).count()) === 0, 20_000, 'Tomas left the call');
    await visible(priya.page.getByRole('button', { name: 'Leave huddle' })).click();
    await until(async () => (await inHuddle(priya.page).count()) === 0, 20_000, 'Priya left the call');
    for (const handle of [tomas, priya]) {
      await until(async () => { const now = await tracks(handle.page); return now.videoLive === 0 && now.audioLive === 0; }, 10_000, `every track ${handle.name} used has stopped`);
    }
    await shot(tomas.page, 'call-ended-phone-dark');
  }, [nisha]);

  await closeContext(priya);
  await closeContext(tomas);
  await closeContext(nisha);
}

// ---- Part 2: a call that can't connect -----------------------------------------------------------------------------
async function partCantConnect() {
  part = 'cant-connect';
  const nisha = await openContext('cant-connect-nisha-laptop-light', { video: true, strict: true });
  const tomas = await openContext('cant-connect-tomas-phone-dark', { video: true, phone: true, theme: 'dark', strict: true });

  await check('status', 'On a strict network with no relay, Nisha (laptop) and Tomas (phone, dark) start and join a call: it says Connecting…, not a timer', nisha, async () => {
    await openChat(nisha, fixture.owner);
    await openChat(tomas, fixture.guest);
    await clearStatusSeen(nisha.page);
    await clearStatusSeen(tomas.page);
    await startCall(nisha);
    await joinCall(tomas);
    await sleep(3_000);
    for (const handle of [nisha, tomas]) {
      const seen = await statusSeen(handle.page);
      assert.ok(seen.includes('Connecting…'), `${handle.name}'s call said Connecting… (seen: ${seen.join(' → ')})`);
      assert.ok(!seen.some((norm) => norm.includes('2 people')), `${handle.name}'s call never showed "2 people" (seen: ${seen.join(' → ')})`);
    }
    await shot(nisha.page, 'connecting-laptop');
    await shot(tomas.page, 'connecting-phone-dark');
    return `Nisha: ${(await statusSeen(nisha.page)).join(' → ')}; Tomas: ${(await statusSeen(tomas.page)).join(' → ')}`;
  }, [tomas]);

  await check('status', 'Then each says Can\'t connect; the open call explains it in plain words; Leave is there; no timer ran', nisha, async () => {
    for (const handle of [nisha, tomas]) {
      await until(async () => /Can't connect/.test(await statusText(handle.page)), CANT_CONNECT_MS, `${handle.name}'s call says Can't connect`);
    }
    for (const handle of [nisha, tomas]) {
      const seen = await statusSeen(handle.page);
      const connecting = seen.indexOf('Connecting…');
      const failed = seen.findIndex((norm) => norm.includes("Can't connect"));
      assert.ok(connecting >= 0 && failed > connecting, `${handle.name}: Connecting… then Can't connect (seen: ${seen.join(' → ')})`);
      assert.ok(!seen.some((norm) => /people/.test(norm)), `${handle.name}'s call never showed a timer with a head count (seen: ${seen.join(' → ')})`);
      assert.equal((await connectedPeers(handle.page)).length, 0, `${handle.name} has no connected peer`);
    }
    // Laptop: the call bar says so and has Leave, without opening the call.
    assert.ok(await view(nisha.page, 'compact-laptop').getByRole('button', { name: 'Leave huddle' }).isVisible());
    await shot(nisha.page, 'cant-connect-laptop-bar');
    await openLaptopPanel(nisha);
    const laptopHelp = await view(nisha.page, 'panel-laptop').innerText();
    assert.match(laptopHelp, /Your network may be blocking calls/);
    await shot(nisha.page, 'cant-connect-laptop-panel');
    // Phone: open the call; the reason and Leave are there.
    await openPhoneCall(tomas);
    const sheet = await view(tomas.page, 'sheet-phone').innerText();
    assert.match(sheet, /Can't connect/);
    assert.match(sheet, /The call couldn't reach the others\. Your network may be blocking calls\./);
    assert.ok(await view(tomas.page, 'sheet-phone').getByRole('button', { name: 'Leave huddle' }).isVisible());
    await shot(tomas.page, 'cant-connect-phone-dark');
    const took = async (page) => page.evaluate(() => {
      const seen = window.__statusSeen || [];
      const a = seen.find((entry) => entry.norm === 'Connecting…');
      const b = seen.find((entry) => entry.norm.includes("Can't connect"));
      return a && b ? Math.round((b.at - a.at) / 100) / 10 : null;
    });
    return `Connecting… lasted ${await took(nisha.page)} s for Nisha and ${await took(tomas.page)} s for Tomas before Can't connect`;
  }, [tomas]);

  await check('leave', 'Both leave a call that can\'t connect: Nisha from the laptop panel, Tomas from his phone', nisha, async () => {
    await view(nisha.page, 'panel-laptop').getByRole('button', { name: 'Leave huddle' }).click();
    await until(async () => (await inHuddle(nisha.page).count()) === 0, 20_000, 'Nisha left the call');
    await view(tomas.page, 'sheet-phone').getByRole('button', { name: 'Leave huddle' }).click();
    await until(async () => (await inHuddle(tomas.page).count()) === 0, 20_000, 'Tomas left the call');
    for (const handle of [nisha, tomas]) {
      await until(async () => (await tracks(handle.page)).audioLive === 0, 10_000, `${handle.name}'s microphone has stopped`);
    }
    await shot(nisha.page, 'cant-connect-left-laptop');
  }, [tomas]);

  await closeContext(tomas);
  await closeContext(nisha);
}

try {
  await partVideo();
  await partCantConnect();
} catch (error) {
  await check('run', `the ${part} part ran to its end`, null, () => { throw error; });
} finally {
  for (const handle of [...open]) await closeContext(handle);
  await slowBrowser.close().catch(() => {});
  await fastBrowser.close().catch(() => {});
  await rm(path.join(output, 'videos-raw'), { recursive: true, force: true }).catch(() => {});
}

part = 'run';
await check('run', `videos: each is at least ${MIN_VIDEO_SECONDS} s long and under 10 MB`, null, async () => {
  assert(videos.length > 0, 'no video was recorded');
  const wrong = [];
  for (const video of videos) {
    if (video.error) wrong.push(`${video.file} was not saved: ${video.error}`);
    else if (!(video.bytes > 0 && video.bytes < 10 * 1024 * 1024)) wrong.push(`${video.file} is ${video.megabytes} MB`);
    else if (!(video.seconds >= MIN_VIDEO_SECONDS)) wrong.push(`${video.file} is only ${video.seconds} s long`);
  }
  assert.equal(wrong.length, 0, wrong.join('; '));
  return videos.map((video) => `${video.file} ${video.seconds} s, ${video.megabytes} MB, ${video.steps} steps`).join('; ');
});
await check('run', 'no page error and no 5xx answer', null, async () => {
  assert.equal(pageErrors.length, 0, pageErrors.slice(0, 5).map((entry) => `${entry.context}: ${entry.message}`).join(' | '));
});
await check('run', 'no console error, other than the allowed ones', null, async () => {
  const unknown = consoleErrors.filter((entry) => !entry.allowed);
  assert.equal(unknown.length, 0, unknown.slice(0, 6).map((entry) => `${entry.context} on ${entry.page}: ${entry.text.slice(0, 260)} (x${entry.count})`).join(' | '));
  const allowed = consoleErrors.reduce((sum, entry) => sum + entry.count, 0);
  return `${allowed} console error${allowed === 1 ? '' : 's'}, all of an allowed kind (the reasons are in summary.json, consoleErrors)`;
});
await writeSummary();
const failed = checks.filter((entry) => entry.status === 'fail');
console.log(`${checks.length} checks, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
