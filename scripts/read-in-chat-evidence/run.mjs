/**
 * Evidence for PR #781: no phone alert for a message already read on your computer.
 *
 *   node scripts/read-in-chat-evidence/run.mjs --out <dir>
 *
 * The product runs in this job: its API (with CI-only web-push keys and message previews on) and its web app. Ben Okafor (made up)
 * uses a real Firefox, HEADED on a virtual screen (Xvfb), driven over WebDriver (geckodriver). He turns on browser notifications in
 * Settings, so his alerts go through Mozilla's real push service and Firefox draws them on that screen; ffmpeg records the screen.
 * Ana Ruiz and Cleo Park (made up) act over the API.
 *
 * What the product does on its own: an alert for a mention waits two minutes, a direct message five. Journey A waits the real two
 * minutes. In the other journeys, the queued alert's job is brought forward once it exists ("fast-forward", said in the caption and
 * the summary): only its start time changes; what it checks and sends is the product's own code.
 *
 * Output: numbered screenshots, videos/*.webm, logs/, summary.json with every check. Exits 1 if any check failed. Nothing secret is
 * printed or stored: sign-ins happen over the API and the session is handed to the browser; no token is ever written out.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const argv = process.argv.slice(2);
const out = resolve(argv[argv.indexOf('--out') + 1] ?? 'evidence-out');
const fixture = JSON.parse(readFileSync(process.env.READ_IN_CHAT_FIXTURE_PATH, 'utf8'));
const WEB = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DATABASE_URL = process.env.DATABASE_URL;
const DISPLAY = ':99';
const SCREEN = { width: 1440, height: 960 };
const DRIVER = 'http://127.0.0.1:4444';
const { ana, ben, cleo } = fixture.people;
const { rooms } = fixture;

const SLOW_MS = 300;
const READ_MS = 3_000;
const HOLD_MS = 2_000;
const TOAST_MS = 5_000;

for (const dir of ['', 'videos', 'logs']) mkdirSync(join(out, dir), { recursive: true });

// ---------------------------------------------------------------------------------------------------------------- checks

const checks = [];
const failure = { look: null };
async function check(name, work) {
  const started = Date.now();
  try {
    const detail = await work();
    checks.push({ name, pass: true, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) });
    console.log(`ok    ${name}`);
    return true;
  } catch (error) {
    checks.push({ name, pass: false, ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) });
    console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    if (failure.look !== null) await failure.look(checks.length).catch(() => undefined);
    return false;
  }
}
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

// ------------------------------------------------------------------------------------------------- screen and recorder

const children = [];
function start(name, command, args) {
  const log = createWriteStream(join(out, 'logs', `${name}.log`));
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, DISPLAY } });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.on('error', (error) => console.log(`${name} could not start: ${error.message}`));
  children.push({ name, child });
  return child;
}

function screenShot(file) {
  const run = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-video_size', `${SCREEN.width}x${SCREEN.height}`, '-i', DISPLAY, '-frames:v', '1', join(out, file)], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`screen capture failed: ${(run.stderr ?? '').slice(0, 300)}`);
}

function windowsOnScreen() {
  const run = spawnSync('xwininfo', ['-root', '-tree', '-display', DISPLAY], { encoding: 'utf8' });
  return (run.stdout ?? '').split('\n').filter((line) => /^\s+0x[0-9a-f]+ /.test(line)).map((line) => line.trim());
}

function startRecording(file, { minSeconds = 30, maxSeconds = 120 } = {}) {
  const child = start(`ffmpeg-${file}`, 'ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-video_size', `${SCREEN.width}x${SCREEN.height}`, '-framerate', '8', '-i', DISPLAY, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '32', '-b:v', '300k', '-pix_fmt', 'yuv420p', join(out, 'videos', file)]);
  let stopped = false;
  const begun = Date.now();
  return async () => {
    if (stopped) return;
    stopped = true;
    // A held state at the end: every recording is at least its minimum length.
    const short = minSeconds * 1000 + 1500 - (Date.now() - begun);
    if (short > 0) await sleep(short);
    child.stdin.write('q');
    await Promise.race([new Promise((done) => child.on('exit', done)), sleep(20_000)]);
    await check(`the recording videos/${file} can be watched: ${String(minSeconds)} to ${String(maxSeconds)} s long, under 10 MB`, async () => {
      const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(out, 'videos', file)], { encoding: 'utf8' });
      const seconds = Number.parseFloat((probe.stdout ?? '').trim());
      const megabytes = statSync(join(out, 'videos', file)).size / 1_048_576;
      expect(Number.isFinite(seconds), `ffprobe gave no length (${(probe.stderr ?? '').slice(0, 200)})`);
      expect(seconds >= minSeconds && seconds <= maxSeconds, `it is ${seconds.toFixed(1)} s long`);
      expect(megabytes < 10, `it is ${megabytes.toFixed(1)} MB`);
      return `${seconds.toFixed(1)} s, ${megabytes.toFixed(2)} MB`;
    });
  };
}

// ------------------------------------------------------------------------------------------------------------ database

/** One read-only (or fast-forward) statement against the job's own disposable database. Ids are UUIDs made by this job. */
function sql(statement) {
  const run = spawnSync('psql', [DATABASE_URL, '-X', '-q', '-t', '-A', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-c', statement], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`psql: ${(run.stderr ?? '').slice(0, 300)}`);
  return (run.stdout ?? '').trim();
}
const uuid = (value) => {
  expect(/^[0-9a-f-]{36}$/.test(String(value)), `not an id: ${String(value)}`);
  return value;
};

/** Ben's queued alert for a message: [delivery id, status], once the product has made it. */
async function benDelivery(messageId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = sql(`SELECT d.id, d.status FROM attention_deliveries d JOIN attention_items i ON i.id = d.attention_item_id
      WHERE i.user_id = '${uuid(ben.id)}' AND i.source_id = '${uuid(messageId)}' ORDER BY d.created_at DESC LIMIT 1`);
    if (row) return row.split('|');
    if (Date.now() > deadline) throw new Error(`no alert was queued for Ben for message ${messageId}`);
    await sleep(500);
  }
}
/** The queued alert's job starts now instead of after the product's delay. Only the start time changes. */
function fastForward(deliveryId) {
  sql(`UPDATE job_queue SET run_at = now() WHERE name = 'attention-delivery' AND status = 'pending' AND data->>'delivery_id' = '${uuid(deliveryId)}'`);
}
/** Wait until the product has decided about the alert: its delivery is no longer queued. */
async function decided(deliveryId, timeoutMs, onWait) {
  const begun = Date.now();
  let told = 0;
  for (;;) {
    const status = sql(`SELECT status FROM attention_deliveries WHERE id = '${uuid(deliveryId)}'`);
    if (status !== 'queued') return status;
    const waited = Date.now() - begun;
    if (waited > timeoutMs) throw new Error(`the alert was still queued after ${String(timeoutMs)} ms`);
    if (onWait && waited - told >= 5_000) {
      told = waited;
      await onWait(waited);
    }
    await sleep(500);
  }
}
const roomRead = (room) => sql(`SELECT coalesce(to_char(last_read_at, 'HH24:MI:SS.MS'), 'never') FROM space_members WHERE space_id = '${uuid(room)}' AND user_id = '${uuid(ben.id)}'`);
const readPast = (room, messageId) => sql(`SELECT (sm.last_read_at >= m.created_at)::text FROM space_members sm JOIN messages m ON m.space_id = sm.space_id
  WHERE sm.space_id = '${uuid(room)}' AND sm.user_id = '${uuid(ben.id)}' AND m.id = '${uuid(messageId)}'`) === 'true';

// ------------------------------------------------------------------------------------------------------------ API

async function call(method, path, { body, bearer } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let json = {};
  try { json = JSON.parse(await response.text()); } catch { json = {}; }
  return { status: response.status, body: json };
}
async function signIn(person) {
  const login = await call('POST', '/api/auth/login', { body: { email: person.email, password: fixture.password } });
  expect(login.status === 200 && typeof login.body.accessToken === 'string', `${person.name} could not sign in: ${String(login.status)}`);
  return { accessToken: login.body.accessToken, refreshToken: login.body.refreshToken };
}
async function post(as, room, content, parentId) {
  const posted = await call('POST', `/api/messages/${room}`, { bearer: as.accessToken, body: { content, ...(parentId ? { parent_id: parentId } : {}) } });
  expect(posted.status === 201 && typeof posted.body.id === 'string', `the message was refused: ${String(posted.status)} ${String(posted.body?.code ?? '')}`);
  return posted.body.id;
}
const mentionBen = (text) => `<@${ben.id}|${ben.name}> ${text}`;

// ------------------------------------------------------------------------------------------------------------ WebDriver

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
async function wd(method, path, body) {
  const response = await fetch(`${DRIVER}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`WebDriver ${method} ${path.replace(/\/session\/[^/]+/, '/session/:id')}: ${json?.value?.error ?? response.status}: ${String(json?.value?.message ?? '').slice(0, 300)}`);
  return json.value;
}

const FIREFOX_PREFS = {
  'permissions.default.desktop-notification': 1,
  'dom.webnotifications.enabled': true,
  'dom.webnotifications.requireuserinteraction': false,
  'alerts.useSystemBackend': false,
  'alerts.disableSlidingEffect': true,
  'alerts.totalOpenTime': 20_000,
  'dom.push.enabled': true,
  'dom.push.connection.enabled': true,
  'dom.push.serverURL': 'wss://push.services.mozilla.com/',
  'dom.serviceWorkers.enabled': true,
  'dom.serviceWorkers.testing.enabled': false,
  'dom.disable_open_during_load': false,
  'browser.aboutwelcome.enabled': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'datareporting.policy.dataSubmissionEnabled': false,
  'app.update.auto': false,
  'app.update.enabled': false,
};

const CAPTION_JS = `
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;background:#111827;color:#ffffff;'
      + 'font:600 17px/1.35 system-ui,sans-serif;text-align:center;pointer-events:none;box-shadow:0 -2px 8px rgba(0,0,0,.35);';
    document.documentElement.appendChild(bar);
  }
  bar.textContent = arguments[0];
  bar.style.display = arguments[0] ? 'block' : 'none';`;

async function openSession() {
  const made = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { prefs: FIREFOX_PREFS } } } });
  const base = `/session/${made.sessionId}`;
  let caption = '';
  let corner = 0;
  const session = {
    capabilities: made.capabilities,
    async go(url) {
      await wd('POST', `${base}/url`, { url });
      await sleep(900);
      await session.recaption();
    },
    exec: (script, ...args) => wd('POST', `${base}/execute/sync`, { script, args }),
    execAsync: (script, ...args) => wd('POST', `${base}/execute/async`, { script, args }),
    async caption(text) { caption = text; await session.recaption(); },
    recaption: () => session.exec(CAPTION_JS, caption).catch(() => undefined),
    async step(text) { await session.caption(text); await sleep(READ_MS); },
    hold: () => sleep(HOLD_MS),
    async find(css, timeoutMs = 20_000) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        try {
          const found = await wd('POST', `${base}/element`, css.startsWith('xpath=') ? { using: 'xpath', value: css.slice(6) } : { using: 'css selector', value: css });
          return found[ELEMENT];
        } catch {
          if (Date.now() > until) throw new Error(`no element ${css} within ${String(timeoutMs)} ms`);
          await sleep(300);
        }
      }
    },
    async click(css, timeoutMs) {
      await wd('POST', `${base}/element/${await session.find(css, timeoutMs)}/click`, {});
      await sleep(SLOW_MS);
    },
    async until(script, what, timeoutMs = 30_000, ...args) {
      const deadline = Date.now() + timeoutMs;
      let last;
      for (;;) {
        last = await session.exec(script, ...args).catch((error) => ({ error: error.message }));
        if (last && !last.error) return last;
        if (Date.now() > deadline) throw new Error(`${what}: not within ${String(timeoutMs)} ms (last: ${JSON.stringify(last).slice(0, 200)})`);
        await sleep(500);
      }
    },
    async uncaptioned(work) {
      await session.exec(CAPTION_JS, '').catch(() => undefined);
      await sleep(250);
      try { return await work(); } finally { await session.recaption(); }
    },
    pageShot: (file) => session.uncaptioned(async () => writeFileSync(join(out, file), Buffer.from(await wd('GET', `${base}/screenshot`), 'base64'))),
    /** A real mouse movement over the page (a trusted pointer event), as a person reading moves the mouse. */
    async touch() {
      corner = (corner + 1) % 4;
      const x = 640 + (corner % 2) * 60;
      const y = 380 + Math.floor(corner / 2) * 40;
      await wd('POST', `${base}/actions`, { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', duration: 250, x, y, origin: 'viewport' }] }] });
      await wd('DELETE', `${base}/actions`).catch(() => undefined);
    },
    handles: () => wd('GET', `${base}/window/handles`),
    handle: () => wd('GET', `${base}/window`),
    async switchTo(handle) { await wd('POST', `${base}/window`, { handle }); await session.recaption(); },
    closeWindow: () => wd('DELETE', `${base}/window`),
    close: () => wd('DELETE', base).catch(() => undefined),
  };
  await wd('POST', `${base}/timeouts`, { script: 60_000 });
  return session;
}

const SHOWN_NOTIFICATIONS = `
  const done = arguments[arguments.length - 1];
  navigator.serviceWorker.getRegistration().then((registration) => (registration ? registration.getNotifications() : []))
    .then((list) => done(list.map((n) => ({ title: n.title, body: n.body, tag: n.tag }))), (error) => done({ error: String(error) }));`;
const CLEAR_NOTIFICATIONS = `
  const done = arguments[arguments.length - 1];
  navigator.serviceWorker.getRegistration().then((r) => (r ? r.getNotifications() : [])).then((list) => { list.forEach((n) => n.close()); done(list.length); }, () => done(0));`;

async function notificationArrives(session, { title, file, before, timeoutMs = 60_000, waiting, arrived }) {
  const begun = Date.now();
  let told = 0;
  for (;;) {
    const shown = await session.execAsync(SHOWN_NOTIFICATIONS);
    const match = Array.isArray(shown) ? shown.find((n) => title.test(n.title)) : undefined;
    if (match !== undefined) {
      if (arrived !== undefined) await session.caption(arrived);
      await sleep(1_200);
      await session.uncaptioned(async () => screenShot(file));
      const known = new Set(before.map((line) => line.split(' ')[0]));
      const added = windowsOnScreen().filter((line) => !known.has(line.split(' ')[0]));
      writeFileSync(join(out, 'logs', `${file}.windows.txt`), `${added.join('\n')}\n`);
      expect(added.length > 0, `the service worker shows "${match.title}" but no new window appeared on the screen`);
      await sleep(TOAST_MS);
      return { ...match, newWindows: added.length };
    }
    const waited = Date.now() - begun;
    if (waited > timeoutMs) throw new Error(`no notification matching ${String(title)} within ${String(timeoutMs)} ms (showing: ${JSON.stringify(shown).slice(0, 200)})`);
    if (waiting !== undefined && waited - told >= 5_000) {
      told = waited;
      await waiting(waited);
    }
    await sleep(500);
  }
}

/** After the product has decided against an alert: nothing is shown by the page's worker, and no new window is on the screen. */
async function noNotification(session, { before, file, settleMs = 12_000 }) {
  await sleep(settleMs); // a push already on its way would have arrived by now
  const shown = await session.execAsync(SHOWN_NOTIFICATIONS);
  const known = new Set(before.map((line) => line.split(' ')[0]));
  const added = windowsOnScreen().filter((line) => !known.has(line.split(' ')[0]));
  await session.uncaptioned(async () => screenShot(file));
  expect(Array.isArray(shown) && shown.length === 0, `the page's worker shows ${JSON.stringify(shown).slice(0, 200)}`);
  expect(added.length === 0, `new window(s) on the screen: ${added.join(' / ').slice(0, 200)}`);
  return 'no notification shown and no new window on the screen';
}

const clock = (ms) => `${String(Math.floor(ms / 60_000))}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}`;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const titleFrom = (sender, room) => new RegExp(`^${escaped(sender)}${room ? ` in #${escaped(room)}` : ''}$`);

/** Ben keeps reading the open page: a small mouse movement every few seconds for `ms`. */
async function keepReading(session, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await session.touch();
    await sleep(Math.min(8_000, Math.max(0, until - Date.now())));
  }
}

/** Wait until the open chat shows a text. */
const chatShows = (session, text, what) => session.until(`return document.body && document.body.innerText.includes(arguments[0]) ? true : null;`, what, 45_000, text);

// ---------------------------------------------------------------------------------------------------------------- main

async function journeys() {
  let session;
  let stop = async () => undefined;
  failure.look = async (number) => {
    screenShot(`fail-${String(number).padStart(2, '0')}-screen.png`);
    if (session === undefined) return;
    const seen = await session.exec(`return { path: location.pathname + location.search, text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 1500) };`).catch(() => ({}));
    writeFileSync(join(out, 'logs', `fail-${String(number).padStart(2, '0')}-page.txt`), `${String(seen.path)}\n${String(seen.text)}\n`);
  };
  const anaSession = await signIn(ana);
  const cleoSession = await signIn(cleo);
  let benSession;
  try {
    await check('Firefox starts on the virtual screen, driven over WebDriver', async () => {
      session = await openSession();
      return `${session.capabilities.browserName} ${session.capabilities.browserVersion}`;
    });
    if (session === undefined) return;

    // ----------------------------------------------------------------------------- setup: Ben turns on browser notifications
    const enabled = await check('Ben signs in and turns on browser notifications: Firefox subscribes at Mozilla\'s push service', async () => {
      benSession = await signIn(ben);
      await session.go(`${WEB}/login`);
      await session.exec(`localStorage.setItem('deft-access-token', arguments[0]); localStorage.setItem('deft-refresh-token', arguments[1]); localStorage.setItem('deft-theme', 'light');`, benSession.accessToken, benSession.refreshToken);
      await session.go(`${WEB}/settings/profile`);
      const card = `xpath=//h4[normalize-space()='Browser notifications']/ancestor::div[contains(@class,'rounded-xl')][1]`;
      await session.find(card, 60_000);
      const section = `xpath=//nav[@aria-label='Profile settings sections']//button[normalize-space()='Availability & notifications']`;
      await session.click(section).catch(() => undefined);
      await session.click(`${card}//button[normalize-space()='Enable']`, 30_000);
      await session.until(`return document.body.innerText.includes('Browser notifications enabled') ? true : null;`, 'the card says "Browser notifications enabled"', 60_000);
      await session.pageShot('00-ben-notifications-enabled.png');
      const host = await session.execAsync(`const done = arguments[arguments.length - 1];
        navigator.serviceWorker.getRegistration('/deft-sw.js').then((r) => r.pushManager.getSubscription()).then((s) => done(s ? new URL(s.endpoint).hostname : null), () => done(null));`);
      expect(typeof host === 'string' && (host === 'mozilla.com' || host.endsWith('.mozilla.com')), `subscribed at ${String(host)}`);
      return `subscribed at ${host}`;
    });
    if (!enabled) return;

    // ----------------------------------------------------------------------------- A. read on the laptop: no phone alert (real two-minute wait)
    await session.go(`${WEB}/chat?space=${rooms.design}`);
    // The product's wait is two real minutes: the recording shows the first half-minute and the last part, said in the captions.
    stop = startRecording('01a-read-as-it-arrives.webm', { minSeconds: 30, maxSeconds: 120 });
    const split = { paused: false, resumed: false };
    let mentionA;
    await check('A. Ben is reading #design when Ana mentions him: the chat is marked read as it arrives', async () => {
      await session.step('A1. Ben Okafor (made up) is working in #design on his laptop. Browser notifications are on.');
      await session.touch();
      await session.step('A2. Ana Ruiz mentions Ben in #design while he is reading it.');
      const before = roomRead(rooms.design);
      mentionA = await post(anaSession, rooms.design, mentionBen('can you check the launch copy before noon?'));
      await chatShows(session, 'can you check the launch copy before noon?', 'the mention shows in Ben\'s open chat');
      await keepReading(session, 4_000);
      expect(readPast(rooms.design, mentionA), `Ben's read marker for #design (${roomRead(rooms.design)}) is not past the mention`);
      await session.pageShot('01-ben-reads-the-mention.png');
      return `read marker moved from ${before} to ${roomRead(rooms.design)}, past the mention`;
    });
    await check('A. after the product\'s real two-minute wait, the alert is not sent: suppressed, nothing on the screen', async () => {
      const [delivery] = await benDelivery(mentionA);
      const before = windowsOnScreen();
      const begun = Date.now();
      const status = await decided(delivery, 200_000, async (ms) => {
        await session.caption(`A3. The product holds a mention alert for two minutes. Ben keeps reading. ${clock(ms)} so far (real time).`);
        await session.touch();
        if (ms >= 30_000 && !split.paused) {
          split.paused = true;
          await session.caption(`A3. ${clock(ms)} of the two minutes so far. The recording pauses here and resumes for the last part.`);
          await sleep(2_000);
          await stop();
        }
        if (ms >= 95_000 && !split.resumed) {
          split.resumed = true;
          stop = startRecording('01b-two-minutes-later-no-alert.webm', { minSeconds: 30, maxSeconds: 120 });
          await session.caption(`A3. Recording again: ${clock(ms)} of the two minutes so far (real time). Ben is still reading #design.`);
        }
      });
      expect(status === 'suppressed', `the alert's delivery is ${status}, not suppressed`);
      await session.caption('A4. Two minutes are up: the alert was not sent, because Ben already read the message here.');
      const nothing = await noNotification(session, { before, file: '02-no-alert-after-two-minutes.png' });
      await session.hold();
      return `decided after ${String(Math.round((Date.now() - begun) / 1000))} s: delivery suppressed (reason read_in_chat); ${nothing}`;
    });
    await stop();

    // ----------------------------------------------------------------------------- B. laptop left open in a meeting: the alert goes
    await session.go(`${WEB}/chat?space=${rooms.ops}`);
    stop = startRecording('02a-laptop-left-open.webm', { minSeconds: 60, maxSeconds: 120 });
    let mentionB;
    await check('B. Ben leaves the laptop open on #ops (visible, focused, untouched for over a minute): Ana\'s mention is NOT marked read', async () => {
      await session.step('B1. Ben is in #ops. Cleo Park says good morning; it shows as it arrives.');
      await session.touch();
      await keepReading(session, 3_000);
      await post(cleoSession, rooms.ops, 'Morning, all. Standup notes are in the doc.');
      await chatShows(session, 'Morning, all.', 'a live message shows in #ops while Ben is there');
      await keepReading(session, 3_000);
      await session.step('B1. Then Ben leaves his laptop open on #ops and walks into a meeting. The window stays visible and focused.');
      const idleFrom = Date.now();
      while (Date.now() - idleFrom < 66_000) {
        await session.caption(`B2. Nobody touches the laptop: ${clock(Date.now() - idleFrom)} without a mouse, key, scroll or touch.`);
        await sleep(5_000);
      }
      const focus = await session.exec(`return { visible: document.visibilityState, focused: document.hasFocus() };`);
      expect(focus.visible === 'visible' && focus.focused === true, `the page is ${JSON.stringify(focus)}: this journey needs it visible and focused`);
      await session.caption('B3. Ana mentions Ben in #ops. It shows on the open screen, but nobody is reading it.');
      mentionB = await post(anaSession, rooms.ops, mentionBen('the rota for Friday is up, please confirm.'));
      await chatShows(session, 'the rota for Friday is up, please confirm.', 'the mention shows on the idle screen');
      await sleep(4_000);
      expect(!readPast(rooms.ops, mentionB), `Ben's read marker for #ops (${roomRead(rooms.ops)}) moved past the mention while nobody touched the page`);
      await session.pageShot('03-idle-laptop-shows-the-mention.png');
      return `visible and focused, idle 66 s: #ops read marker stays at ${roomRead(rooms.ops)}, before the mention`;
    });
    await stop();
    stop = startRecording('02b-the-alert-goes-and-back-from-the-meeting.webm', { minSeconds: 30, maxSeconds: 120 });
    await check('B. the alert goes to Ben (fast-forwarded): the notification arrives with the sender, the room and the text', async () => {
      const [delivery] = await benDelivery(mentionB);
      const before = windowsOnScreen();
      await session.caption('B4. Fast-forward: the queued alert starts now instead of in two minutes (only its start time changes).');
      fastForward(delivery);
      const seen = await notificationArrives(session, {
        title: titleFrom(ana.name, 'ops'), file: '04-idle-laptop-alert-arrives.png', before, timeoutMs: 60_000,
        arrived: 'B5. The alert arrives: Ben was not reading, so his phone and this browser are told.',
      });
      expect(String(seen.body).includes('rota for Friday'), `the alert says "${String(seen.body)}"`);
      expect(await decided(delivery, 10_000) === 'sent', 'the delivery is not recorded as sent');
      return `"${seen.title}" / "${seen.body}"`;
    });
    await check('B. back from the meeting: Ben\'s first touch marks #ops read', async () => {
      await sleep(5_000);
      await session.step('B6. Back from the meeting: Ben moves the mouse.');
      await session.touch();
      await sleep(2_500);
      expect(readPast(rooms.ops, mentionB), `#ops read marker (${roomRead(rooms.ops)}) did not move on the first touch`);
      await session.pageShot('05-back-first-touch-marks-read.png');
      await session.hold();
      return `#ops read marker now ${roomRead(rooms.ops)}, past the mention`;
    });
    await stop();
    await session.execAsync(CLEAR_NOTIFICATIONS).catch(() => undefined);

    // ----------------------------------------------------------------------------- C. reading another channel only: the alert goes
    await session.go(`${WEB}/chat?space=${rooms.ops}`);
    stop = startRecording('03-other-channel-and-dm.webm', { minSeconds: 45, maxSeconds: 120 });
    let mentionC;
    await check('C. Ben is reading #ops; Ana mentions him in #design and Cleo reads #design: Ben\'s alert still goes', async () => {
      await session.step('C1. Ben is reading #ops, not #design.');
      await session.touch();
      const before = windowsOnScreen();
      mentionC = await post(anaSession, rooms.design, mentionBen('one more look at the pricing table, please.'));
      await session.caption('C2. Ana mentions Ben in #design. Cleo Park opens #design and reads it; Ben does not.');
      const cleoRead = await call('POST', `/api/spaces/${rooms.design}/read`, { bearer: cleoSession.accessToken });
      expect(cleoRead.status === 200, `Cleo's read was refused: ${String(cleoRead.status)}`);
      await keepReading(session, 4_000);
      expect(!readPast(rooms.design, mentionC), 'Ben\'s #design marker moved although he only read #ops');
      const [delivery] = await benDelivery(mentionC);
      await session.caption('C3. Fast-forward: the queued alert starts now instead of in two minutes.');
      fastForward(delivery);
      const seen = await notificationArrives(session, {
        title: titleFrom(ana.name, 'design'), file: '06-other-channel-alert-arrives.png', before, timeoutMs: 60_000,
        arrived: 'C4. The alert arrives: reading #ops, or someone else reading #design, does not count for Ben.',
      });
      return `"${seen.title}" / "${seen.body}"; Cleo's read of #design changed nothing for Ben`;
    });

    // ----------------------------------------------------------------------------- D. a direct message read on the laptop: no alert
    await sleep(15_000);
    await session.execAsync(CLEAR_NOTIFICATIONS).catch(() => undefined);
    await session.go(`${WEB}/chat?space=${rooms.dm}`);
    await check('D. Ben is in his direct messages with Ana when she writes: no alert (fast-forwarded past the five-minute wait)', async () => {
      await session.step('D1. Ben is reading his direct messages with Ana.');
      await session.touch();
      const before = windowsOnScreen();
      const dm = await post(anaSession, rooms.dm, 'Lunch at one, the usual place?');
      await chatShows(session, 'Lunch at one, the usual place?', 'the direct message shows');
      await keepReading(session, 4_000);
      expect(readPast(rooms.dm, dm), 'the direct message was not marked read while Ben read it');
      const [delivery] = await benDelivery(dm);
      await session.caption('D2. Fast-forward: the queued alert starts now instead of in five minutes.');
      fastForward(delivery);
      const status = await decided(delivery, 30_000);
      expect(status === 'suppressed', `the alert's delivery is ${status}, not suppressed`);
      await session.caption('D3. No alert: Ben read the direct message here.');
      const nothing = await noNotification(session, { before, file: '07-dm-read-no-alert.png', settleMs: 8_000 });
      await session.pageShot('08-dm-read.png');
      await session.hold();
      return `delivery suppressed; ${nothing}`;
    });
    await stop();

    // ----------------------------------------------------------------------------- E. a thread: only reading the thread counts
    const parent = await post(benSession, rooms.design, 'Draft of the launch announcement is in the doc.');
    await session.go(`${WEB}/chat?space=${rooms.design}`);
    stop = startRecording('04-thread.webm', { minSeconds: 45, maxSeconds: 120 });
    await check('E. Ben reads #design but not the thread: Ana\'s reply in his thread still alerts him', async () => {
      await session.step('E1. Ben is reading #design. His own message there has a thread, which he has not opened.');
      await session.touch();
      const before = windowsOnScreen();
      const reply = await post(anaSession, rooms.design, 'Looks good, two small wording changes in the second paragraph.', parent);
      await keepReading(session, 4_000);
      const [delivery] = await benDelivery(reply);
      await session.caption('E2. Ana replies in the thread. Fast-forward: the queued alert starts now.');
      fastForward(delivery);
      const seen = await notificationArrives(session, {
        title: new RegExp(`^${escaped(ana.name)}`), file: '09-thread-not-open-alert-arrives.png', before, timeoutMs: 60_000,
        arrived: 'E3. The alert arrives: reading the channel does not count for a reply in a thread.',
      });
      return `"${seen.title}" / "${seen.body}"`;
    });
    await sleep(15_000);
    await session.execAsync(CLEAR_NOTIFICATIONS).catch(() => undefined);
    await check('E. Ben has the thread open when Ana replies again: no alert', async () => {
      await session.go(`${WEB}/chat?space=${rooms.design}&thread=${parent}`);
      await session.step('E4. Ben opens the thread and is reading it.');
      await chatShows(session, 'two small wording changes', 'the thread panel shows the first reply');
      await session.touch();
      // The page was just loaded: wait until a live message shows in #design, so the
      // page has joined the room before Ana replies (a reply sent before the join is not live).
      await keepReading(session, 3_000);
      await post(cleoSession, rooms.design, 'I will read the thread too.');
      await chatShows(session, 'I will read the thread too.', 'a live message shows in #design while Ben is there');
      const before = windowsOnScreen();
      const reply = await post(anaSession, rooms.design, 'And the date in the title should be Tuesday.', parent);
      await chatShows(session, 'the date in the title should be Tuesday', 'the second reply shows in the open thread');
      await keepReading(session, 4_000);
      const [delivery] = await benDelivery(reply);
      await session.caption('E5. Fast-forward: the queued alert starts now.');
      fastForward(delivery);
      const status = await decided(delivery, 30_000);
      expect(status === 'suppressed', `the alert's delivery is ${status}, not suppressed`);
      await session.caption('E6. No alert: Ben read the reply in the open thread.');
      const nothing = await noNotification(session, { before, file: '10-thread-read-no-alert.png', settleMs: 8_000 });
      await session.pageShot('11-thread-open.png');
      await session.hold();
      return `delivery suppressed; ${nothing}`;
    });
    await stop();

    // ----------------------------------------------------------------------------- phone width and dark theme
    await check('phone width: Ben\'s #design chat at 390 px', async () => {
      const main = await session.handle();
      await session.exec(`window.open(arguments[0], 'phone', 'popup,width=390,height=844');`, `${WEB}/chat?space=${rooms.design}`);
      await sleep(2_000);
      const phone = (await session.handles()).find((handle) => handle !== main);
      expect(phone !== undefined, 'the phone-width window did not open');
      await session.switchTo(phone);
      try {
        await chatShows(session, 'Draft of the launch announcement', 'the phone-width chat loads');
        const width = await session.exec(`return window.innerWidth;`);
        expect(width >= 380 && width <= 400, `the window is ${String(width)} px wide`);
        await session.pageShot('12-phone-width-chat.png');
        return `innerWidth ${String(width)}`;
      } finally {
        await session.closeWindow().catch(() => undefined);
        await session.switchTo(main);
      }
    });
    await check('dark theme: the same chat', async () => {
      await session.exec(`localStorage.setItem('deft-theme', 'dark');`);
      await session.go(`${WEB}/chat?space=${rooms.design}`);
      await chatShows(session, 'Draft of the launch announcement', 'the dark chat loads');
      const dark = await session.exec(`return document.documentElement.classList.contains('dark');`);
      expect(dark === true, 'the page is not in its dark theme');
      await session.pageShot('13-dark-chat.png');
    });
  } finally {
    failure.look = null;
    await stop();
    if (session !== undefined) await session.close();
  }
}

async function main() {
  start('xvfb', 'Xvfb', [DISPLAY, '-screen', '0', `${SCREEN.width}x${SCREEN.height}x24`, '-nolisten', 'tcp', '-ac']);
  await sleep(2_000);
  start('geckodriver', 'geckodriver', ['--port', '4444']);
  await check('the virtual screen and the driver are up', async () => {
    const until = Date.now() + 20_000;
    for (;;) {
      try {
        const status = await wd('GET', '/status');
        expect(status.ready === true, 'geckodriver is not ready');
        break;
      } catch (error) {
        if (Date.now() > until) throw error;
        await sleep(500);
      }
    }
  });
  await journeys();
}

let crashed = null;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? error.message : String(error);
  console.log(`STOPPED: ${crashed}`);
} finally {
  for (const { child } of children.reverse()) child.kill('SIGTERM');
}
const failed = checks.filter((entry) => !entry.pass);
writeFileSync(join(out, 'summary.json'), `${JSON.stringify({
  feature: 'PR #781: no phone alert for a message already read on your computer',
  people: 'made up: Ana Ruiz, Ben Okafor, Cleo Park, Omar Diaz (Northwind Studio)',
  switch: 'none: the change has no switch',
  fastForward: 'journeys B to E bring the queued alert\'s job forward once it exists (job_queue.run_at = now()); journey A waits the real two minutes',
  at: new Date().toISOString(), commit: process.env.GITHUB_SHA ?? null, passed: checks.length - failed.length, failed: failed.length, crashed, checks,
}, null, 2)}\n`);
console.log(`${String(checks.length - failed.length)} passed, ${String(failed.length)} failed${crashed === null ? '' : ', and the run stopped early'}`);
process.exit(failed.length === 0 && crashed === null && checks.length > 1 ? 0 : 1);
