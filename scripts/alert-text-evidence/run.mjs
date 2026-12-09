/**
 * Evidence for PR #784: a per-person "Show message text in alerts" setting.
 *
 *   node scripts/alert-text-evidence/run.mjs --out <dir> [--switch-off]
 *
 * The product runs in this job: its API (with CI-only web-push keys) and its web app. Ben Okafor (made up) uses a real Firefox,
 * HEADED on a virtual screen (Xvfb), driven over WebDriver (geckodriver). He turns on browser notifications in Settings, so his
 * alerts go through Mozilla's real push service and Firefox draws them on that screen; ffmpeg records the screen. Ana Ruiz (made up)
 * writes over the API.
 *
 * Default run: the workspace shows message text (its switch on). The setting is on by default; Ben turns it off, alerts say who and
 * where and "New message"; he turns it on again. With --switch-off: the API runs with the workspace switch off; the setting is not
 * offered and alerts carry no text whatever Ben chose.
 *
 * A mention's alert waits two minutes and a direct message's five; once the queued alert exists, its job is brought forward
 * ("fast-forward", said in the captions and the summary): only its start time changes.
 *
 * Output: numbered screenshots, videos/*.webm, logs/, summary.json (summary-switch-off.json) with every check. Nothing secret is
 * printed or stored: sign-ins happen over the API and the session is handed to the browser; no token is ever written out.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const argv = process.argv.slice(2);
const out = resolve(argv[argv.indexOf('--out') + 1] ?? 'evidence-out');
const fixture = JSON.parse(readFileSync(process.env.ALERT_TEXT_FIXTURE_PATH, 'utf8'));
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

const SWITCH_OFF = argv.includes('--switch-off');
const TEXT_LABEL = 'Show message text in alerts';
const textBox = `xpath=//label[contains(normalize-space(), '${TEXT_LABEL}')]//input[@type='checkbox']`;
const benTextSetting = () => sql(`SELECT coalesce(notification_preferences->'push'->>'message_previews', 'absent') FROM users WHERE id = '${uuid(ben.id)}'`);
async function settingBecomes(value) {
  const until = Date.now() + 20_000;
  for (;;) {
    const now = benTextSetting();
    if (now === value) return now;
    if (Date.now() > until) throw new Error(`Ben's saved setting is ${now}, not ${value}`);
    await sleep(400);
  }
}

/** Ana writes; Ben's queued alert is brought forward; the alert must arrive. Returns what the alert said. */
async function alertFor(session, { content, room, title, file, caption, arrived }) {
  await session.execAsync(CLEAR_NOTIFICATIONS).catch(() => undefined);
  await sleep(1_000);
  const before = windowsOnScreen();
  const id = await post(anaSession, room, content);
  const [delivery] = await benDelivery(id);
  await session.caption(caption);
  fastForward(delivery);
  const seen = await notificationArrives(session, { title, file, before, timeoutMs: 60_000, arrived });
  return seen;
}

let anaSession;

async function openSettings(session) {
  await session.go(`${WEB}/settings/profile`);
  const card = `xpath=//h4[normalize-space()='Browser notifications']/ancestor::div[contains(@class,'rounded-xl')][1]`;
  await session.find(card, 60_000);
  const section = `xpath=//nav[@aria-label='Profile settings sections']//button[normalize-space()='Availability & notifications']`;
  await session.click(section).catch(() => undefined);
  return card;
}

async function journeys() {
  let session;
  let stop = async () => undefined;
  failure.look = async (number) => {
    screenShot(`fail-${String(number).padStart(2, '0')}-screen.png`);
    if (session === undefined) return;
    const seen = await session.exec(`return { path: location.pathname + location.search, text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 1500) };`).catch(() => ({}));
    writeFileSync(join(out, 'logs', `fail-${String(number).padStart(2, '0')}-page.txt`), `${String(seen.path)}\n${String(seen.text)}\n`);
  };
  anaSession = await signIn(ana);
  const prefix = SWITCH_OFF ? 's' : '';
  try {
    await check('Firefox starts on the virtual screen, driven over WebDriver', async () => {
      session = await openSession();
      return `${session.capabilities.browserName} ${session.capabilities.browserVersion}`;
    });
    if (session === undefined) return;

    const enabled = await check('Ben signs in and turns on browser notifications: Firefox subscribes at Mozilla\'s push service', async () => {
      const benSession = await signIn(ben);
      await session.go(`${WEB}/login`);
      await session.exec(`localStorage.setItem('deft-access-token', arguments[0]); localStorage.setItem('deft-refresh-token', arguments[1]); localStorage.setItem('deft-theme', 'light');`, benSession.accessToken, benSession.refreshToken);
      const card = await openSettings(session);
      await session.click(`${card}//button[normalize-space()='Enable']`, 30_000);
      await session.until(`return document.body.innerText.includes('Browser notifications enabled') ? true : null;`, 'the card says "Browser notifications enabled"', 60_000);
      const host = await session.execAsync(`const done = arguments[arguments.length - 1];
        navigator.serviceWorker.getRegistration('/deft-sw.js').then((r) => r.pushManager.getSubscription()).then((s) => done(s ? new URL(s.endpoint).hostname : null), () => done(null));`);
      expect(typeof host === 'string' && (host === 'mozilla.com' || host.endsWith('.mozilla.com')), `subscribed at ${String(host)}`);
      return `subscribed at ${host}`;
    });
    if (!enabled) return;

    if (SWITCH_OFF) {
      // ----------------------------------------------------------------------------- the workspace switch is off
      stop = startRecording('s1-workspace-switch-off.webm', { minSeconds: 30, maxSeconds: 120 });
      await check('workspace switch OFF: the setting is not offered, and Ben\'s own choice (never turned off) changes nothing', async () => {
        await session.exec(`document.evaluate(arguments[0], document, null, 9, null).singleNodeValue?.scrollIntoView({ block: 'center' });`, "//h4[normalize-space()='Browser notifications']/ancestor::div[contains(@class,'rounded-xl')][1]");
        await session.step('S1. This workspace does not show message text in alerts at all (its switch is off).');
        await session.until(`return document.body.innerText.includes(arguments[0]) ? null : true;`, 'the settings card has no message-text setting', 10_000, TEXT_LABEL);
        expect(benTextSetting() !== 'false', `Ben's saved setting is ${benTextSetting()}`);
        await session.pageShot('s1-settings-without-the-setting.png');
        return `"${TEXT_LABEL}" not on the card; Ben's own setting ${benTextSetting()} (on)`;
      });
      await check('workspace switch OFF: Ana\'s mention alerts Ben with who and where, without the text', async () => {
        await session.go(`${WEB}/chat?space=${rooms.ops}`);
        await session.step('S2. Ben is in #ops. Ana mentions him in #design.');
        const seen = await alertFor(session, {
          content: mentionBen('budget sheet v3 is final.'), room: rooms.design, title: new RegExp(`^${escaped(ana.name)}`),
          file: 's2-switch-off-alert-without-text.png', caption: 'S3. Fast-forward: the queued alert starts now instead of in two minutes.',
          arrived: 'S4. The alert names Ana; this workspace shows no message text, so the alert has none.',
        });
        expect(!JSON.stringify(seen).includes('budget sheet'), `the alert carries the text: ${JSON.stringify(seen)}`);
        await session.hold();
        return `"${seen.title}" / "${seen.body}"`;
      });
      await stop();
      return;
    }

    // ----------------------------------------------------------------------------- the setting: on by default
    await check('the setting is on until Ben turns it off: checked, and nothing saved for it yet', async () => {
      const checked = await session.until(`const box = document.evaluate(arguments[0], document, null, 9, null).singleNodeValue; return box ? { checked: box.checked } : null;`, 'the setting shows', 20_000, textBox.slice(6));
      expect(checked.checked === true, 'the box is not ticked');
      expect(benTextSetting() === 'absent', `Ben's saved setting is ${benTextSetting()}`);
      await session.exec(`document.evaluate(arguments[0], document, null, 9, null).singleNodeValue?.scrollIntoView({ block: 'center' });`, textBox.slice(6));
      await session.pageShot('01-setting-on-by-default.png');
      return `ticked; saved value ${benTextSetting()}`;
    });

    await session.go(`${WEB}/chat?space=${rooms.ops}`);
    stop = startRecording('01-text-on-then-off.webm', { minSeconds: 45, maxSeconds: 120 });
    await check('on (the default): Ana\'s mention alerts Ben with the message text', async () => {
      await session.step('1. Ben Okafor (made up) is in #ops. "Show message text in alerts" is on, as it is for everyone at first.');
      const seen = await alertFor(session, {
        content: mentionBen('the launch numbers are in: 42 signups.'), room: rooms.design, title: titleFrom(ana.name, 'design'),
        file: '02-on-alert-with-text.png', caption: '2. Ana Ruiz mentions Ben in #design. Fast-forward: the queued alert starts now instead of in two minutes.',
        arrived: '3. The alert shows who, where, and what Ana wrote.',
      });
      expect(String(seen.body).includes('42 signups'), `the alert says "${String(seen.body)}"`);
      return `"${seen.title}" / "${seen.body}"`;
    });
    await check('Ben turns it off in Settings: saved as off', async () => {
      await openSettings(session);
      await session.step('4. Ben opens Settings and turns off "Show message text in alerts".');
      await session.click(textBox, 20_000);
      await settingBecomes('false');
      await session.until(`const box = document.evaluate(arguments[0], document, null, 9, null).singleNodeValue; return box && !box.checked ? true : null;`, 'the box shows unticked', 10_000, textBox.slice(6));
      await session.exec(`document.evaluate(arguments[0], document, null, 9, null).singleNodeValue?.scrollIntoView({ block: 'center' });`, textBox.slice(6));
      await session.pageShot('03-setting-off.png');
      await session.hold();
      return `saved value ${benTextSetting()}`;
    });
    await check('off: Ana\'s mention alerts Ben with who and where, without the text', async () => {
      await session.go(`${WEB}/chat?space=${rooms.ops}`);
      const seen = await alertFor(session, {
        content: mentionBen('salary bands for 2027 are attached.'), room: rooms.design, title: titleFrom(ana.name, 'design'),
        file: '04-off-alert-without-text.png', caption: '5. Ana mentions Ben again. Fast-forward: the queued alert starts now.',
        arrived: '6. Off: the alert says Ana Ruiz in #design, and "New message". The text stays in Deft.',
      });
      expect(seen.body === 'New message', `the alert says "${String(seen.body)}"`);
      expect(!JSON.stringify(seen).includes('salary'), `the alert carries the text: ${JSON.stringify(seen)}`);
      return `"${seen.title}" / "${seen.body}"`;
    });
    await check('off: a direct message alerts Ben with the sender only', async () => {
      const seen = await alertFor(session, {
        content: 'Can you call me about the offer before five?', room: rooms.dm, title: titleFrom(ana.name),
        file: '05-off-dm-without-text.png', caption: '7. Ana sends Ben a direct message. Fast-forward: the queued alert starts now instead of in five minutes.',
        arrived: '8. Off: the alert names Ana, and "New message".',
      });
      expect(seen.body === 'New message', `the alert says "${String(seen.body)}"`);
      expect(!JSON.stringify(seen).includes('offer'), `the alert carries the text: ${JSON.stringify(seen)}`);
      await session.hold();
      return `"${seen.title}" / "${seen.body}"`;
    });
    await stop();

    stop = startRecording('02-back-on.webm', { minSeconds: 30, maxSeconds: 120 });
    await check('Ben turns it back on: saved as on, and the next alert shows the text again', async () => {
      await openSettings(session);
      await session.step('9. Ben turns "Show message text in alerts" back on.');
      await session.click(textBox, 20_000);
      await settingBecomes('true');
      await session.go(`${WEB}/chat?space=${rooms.ops}`);
      const seen = await alertFor(session, {
        content: mentionBen('standup moved to 10:30.'), room: rooms.design, title: titleFrom(ana.name, 'design'),
        file: '06-back-on-alert-with-text.png', caption: '10. Ana mentions Ben. Fast-forward: the queued alert starts now.',
        arrived: '11. On again: the alert shows the text.',
      });
      expect(String(seen.body).includes('standup moved'), `the alert says "${String(seen.body)}"`);
      await session.hold();
      return `"${seen.title}" / "${seen.body}"; saved value ${benTextSetting()}`;
    });
    await stop();

    // ----------------------------------------------------------------------------- phone width and dark theme
    await check('phone width: the setting at 390 px', async () => {
      const main = await session.handle();
      await session.exec(`window.open(arguments[0], 'phone', 'popup,width=390,height=844');`, `${WEB}/settings/profile`);
      await sleep(2_000);
      const phone = (await session.handles()).find((handle) => handle !== main);
      expect(phone !== undefined, 'the phone-width window did not open');
      await session.switchTo(phone);
      try {
        const section = `xpath=//nav[@aria-label='Profile settings sections']//button[normalize-space()='Availability & notifications']`;
        await session.find(`xpath=//h4[normalize-space()='Browser notifications']`, 60_000);
        await session.click(section).catch(() => undefined);
        const box = await session.find(textBox, 20_000);
        await session.exec(`arguments[0].scrollIntoView({ block: 'center' });`, { [ELEMENT]: box });
        const width = await session.exec(`return window.innerWidth;`);
        expect(width >= 380 && width <= 400, `the window is ${String(width)} px wide`);
        await session.pageShot('07-phone-width-setting.png');
        return `innerWidth ${String(width)}`;
      } finally {
        await session.closeWindow().catch(() => undefined);
        await session.switchTo(main);
      }
    });
    await check('dark theme: the setting', async () => {
      await session.exec(`localStorage.setItem('deft-theme', 'dark');`);
      await openSettings(session);
      const box = await session.find(textBox, 20_000);
      await session.exec(`arguments[0].scrollIntoView({ block: 'center' });`, { [ELEMENT]: box });
      const dark = await session.exec(`return document.documentElement.classList.contains('dark');`);
      expect(dark === true, 'the page is not in its dark theme');
      await session.pageShot('08-dark-setting.png');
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
writeFileSync(join(out, SWITCH_OFF ? 'summary-switch-off.json' : 'summary.json'), `${JSON.stringify({
  feature: 'PR #784: a per-person "Show message text in alerts" setting',
  people: 'made up: Ana Ruiz, Ben Okafor, Cleo Park, Omar Diaz (Northwind Studio)',
  switch: 'PUSH_MESSAGE_PREVIEWS_ENABLED: on in summary.json (the default); off in summary-switch-off.json, where the setting is not offered and alerts carry no text',
  fastForward: 'every alert\'s queued job is brought forward once it exists (job_queue.run_at = now()), so no journey waits the two- or five-minute delay; that delay is unchanged by this PR',
  at: new Date().toISOString(), commit: process.env.GITHUB_SHA ?? null, passed: checks.length - failed.length, failed: failed.length, crashed, checks,
}, null, 2)}\n`);
console.log(`${String(checks.length - failed.length)} passed, ${String(failed.length)} failed${crashed === null ? '' : ', and the run stopped early'}`);
process.exit(failed.length === 0 && crashed === null && checks.length > 1 ? 0 : 1);
