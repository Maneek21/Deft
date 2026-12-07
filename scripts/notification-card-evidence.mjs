// Evidence for #723: the Browser notifications card (Settings, Profile) has one control size and matches the page.
//
// Runs on CI only (notification-card-evidence.yml), in Chromium, against production builds of the web app, a real
// API and a disposable database with one made-up person. Called twice:
//   before   master's build: screenshots of the card and its measurements, for the before/after pairs
//   after    this branch's build: every state, measured and asserted; the before/after pairs; a phone video
// It writes, into DEFT_EVIDENCE_DIR: numbered screenshots, pair-*.png, videos/phone-states.webm and summary.json,
// and exits non-zero if any check fails.
//
// The card's STATES are stand-ins, and the captions say so. A browser on CI has no push service, so:
//   - GET /api/push/status is answered here (configured or not, and the registered devices);
//   - the browser's notification permission is set here (default, granted, denied);
//   - "this browser is a registered device" is a stand-in push subscription.
// The person's own preferences (enabled, channels, quiet hours) are real: they are saved through the API.
// Nothing about the layout is a stand-in: it is the real page of the real build.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const phase = process.argv[2];
assert(phase === 'before' || phase === 'after', 'usage: notification-card-evidence.mjs before|after');
const base = (process.env.DEFT_WEB_URL || 'http://localhost:4010').replace(/\/$/, '');
const apiBase = (process.env.DEFT_API_URL || 'http://localhost:4011').replace(/\/$/, '');
const output = process.env.DEFT_EVIDENCE_DIR;
if (!output) throw new Error('DEFT_EVIDENCE_DIR is required');
const fixture = JSON.parse(await readFile(process.env.DEFT_EVIDENCE_FIXTURE_PATH, 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOLD = 1_500;
/** Each state stays on screen this long in the video, so a person can read it. */
const HOLD_IN_VIDEO = 2_500;
const SLOW_MO = 300;

const VIEWPORTS = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } };
const THEMES = ['light', 'dark'];
const CHIPS = ['Email', 'Chat', 'Tasks', 'Approvals', 'Calendar', 'Agents'];

// ---- The stand-in answers ---------------------------------------------------------------------------------------------
const ENDPOINT = 'https://push.example.test/stand-in-subscription';
const DEVICE = {
  id: 'stand-in-device', endpoint_hash: createHash('sha256').update(ENDPOINT).digest('hex'),
  device_name: 'Google Chrome', user_agent: null, last_used_at: null, created_at: '2026-01-01T00:00:00Z',
};
const PUSH_OFF = { enabled: false, email: false, chat: true, tasks: true, approvals: true, calendar: true, agents: true, quiet_hours: { enabled: false, start: '22:00', end: '08:00' } };
const PUSH_ON = { ...PUSH_OFF, enabled: true, calendar: false, quiet_hours: { enabled: true, start: '22:00', end: '08:00' } };
const STATES = {
  'not-configured': { title: 'not configured by the administrator', status: { configured: false, public_key: null, devices: [] }, permission: 'default', subscribed: false, push: PUSH_OFF, waitFor: 'has not configured browser notifications' },
  ready: { title: 'ready to enable', status: { configured: true, public_key: 'c3RhbmQtaW4ta2V5', devices: [] }, permission: 'default', subscribed: false, push: PUSH_OFF, waitFor: null },
  enabled: { title: 'enabled, one device, quiet hours on', status: { configured: true, public_key: 'c3RhbmQtaW4ta2V5', devices: [DEVICE] }, permission: 'granted', subscribed: true, push: PUSH_ON, waitFor: 'Send test' },
  blocked: { title: 'blocked in the browser', status: { configured: true, public_key: 'c3RhbmQtaW4ta2V5', devices: [] }, permission: 'denied', subscribed: false, push: PUSH_OFF, waitFor: 'Notifications are blocked in browser settings' },
};

/** Before any page script: the theme, the permission and the stand-in subscription of the state being shown. */
function standIns() {
  let state = null;
  try { state = JSON.parse(localStorage.getItem('evidence-card-state') || 'null'); } catch { /* none */ }
  if (!state) return;
  localStorage.setItem('deft-theme', state.theme);
  const permission = state.permission;
  Object.defineProperty(window, 'Notification', { configurable: true, value: Object.assign(function Notification() {}, { permission, requestPermission: async () => permission }) });
  if (navigator.serviceWorker) {
    navigator.serviceWorker.getRegistration = async () => (state.subscribed
      ? { pushManager: { getSubscription: async () => ({ endpoint: state.endpoint }) } }
      : undefined);
  }
}

// ---- Measuring the card ---------------------------------------------------------------------------------------------
function measure(chipLabels) {
  const card = [...document.querySelectorAll('h4')].find((node) => node.textContent.trim() === 'Browser notifications').closest('.rounded-xl');
  const box = (node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      label: (node.textContent || node.getAttribute('aria-label') || node.value || '').trim(),
      height: Math.round(rect.height * 10) / 10, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
      font: style.fontSize, lineHeight: style.lineHeight, radius: style.borderTopLeftRadius, border: style.borderTopWidth,
      background: style.backgroundColor, color: style.color, pressed: node.getAttribute('aria-pressed'),
    };
  };
  const present = (label) => { const node = [...card.querySelectorAll('button')].find((button) => button.textContent.trim() === label); return node ? box(node) : null; };
  const pageButton = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Set DND');
  // The title of the first notification row on the page (Settings, Profile, "Notifications"); its description follows it.
  const notifications = [...document.querySelectorAll('h3')].find((node) => node.textContent.trim() === 'Notifications').closest('.space-y-3');
  const rowTitle = notifications.querySelector('.grid label span > span');
  const to = [...card.querySelectorAll('span')].find((node) => node.textContent.trim() === 'to');
  const quiet = [...card.querySelectorAll('label')].find((node) => node.textContent.includes('Quiet hours'));
  return {
    page: { button: box(pageButton), rowTitle: box(rowTitle), rowDescription: box(rowTitle.nextElementSibling) },
    title: box(card.querySelector('h4')), description: box(card.querySelector('h4 + p')),
    actions: ['Enable', 'Send test', 'Pause alerts'].map(present).filter(Boolean),
    chips: chipLabels.map(present).filter(Boolean),
    times: [...card.querySelectorAll('input[type="time"]')].map(box),
    badge: card.querySelector('[data-enabled-badge]') ? box(card.querySelector('[data-enabled-badge]')) : null,
    remove: card.querySelector('button[aria-label="Remove device"]') ? box(card.querySelector('button[aria-label="Remove device"]')) : null,
    to: to ? box(to) : null, quietLabel: quiet ? box(quiet) : null,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    cardOverflow: card.scrollWidth - card.clientWidth,
  };
}
const near = (a, b, by = 1) => Math.abs(a - b) <= by;
const middle = (item) => (item.top + item.bottom) / 2;
const sizes = (m) => [...m.actions, ...m.chips, ...m.times].map((control) => `${control.label || 'time'} ${control.height}px/${control.font}`).join(', ');

/** The layout rules of #723, on the real page. Returns one line for the report. */
function assertLayout(m, where, state, width) {
  const controls = [...m.actions, ...m.chips, ...m.times];
  assert(controls.length > 0, `${where}: the card shows a control`);
  for (const control of controls) assert(near(control.height, m.page.button.height), `${where}: "${control.label}" is ${control.height}px tall, the page's buttons are ${m.page.button.height}px`);
  for (const control of [...m.actions, ...m.chips]) assert.equal(control.font, m.page.button.font, `${where}: "${control.label}" text is ${control.font}, the page's buttons are ${m.page.button.font}`);
  assert(new Set(m.times.map((time) => time.font)).size <= 1, `${where}: both times have one text size`);
  for (const action of m.actions) assert.equal(action.radius, m.page.button.radius, `${where}: "${action.label}" has the page buttons' corner radius`);
  assert.equal(m.title.font, m.page.rowTitle.font, `${where}: the card title is the size of a row title`);
  assert.deepEqual([m.description.font, m.description.lineHeight], [m.page.rowDescription.font, m.page.rowDescription.lineHeight], `${where}: the card description is the size of a row description`);
  assert(m.pageOverflow <= 1, `${where}: the page overflows sideways by ${m.pageOverflow}px`);
  assert(m.cardOverflow <= 1, `${where}: the card overflows sideways by ${m.cardOverflow}px`);
  if (state === 'enabled') {
    assert.equal(controls.length, 10, `${where}: Send test, Pause alerts, six chips and two times`);
    const [send, pause] = ['Send test', 'Pause alerts'].map((label) => m.actions.find((action) => action.label === label));
    assert.deepEqual([pause.border, pause.background], [send.border, send.background], `${where}: Pause alerts has the border and fill of Send test`);
    assert.notEqual(pause.border, '0px', `${where}: Pause alerts has a border`);
    const [from, until] = m.times;
    assert(near(middle(from), middle(until)) && near(middle(from), middle(m.to), 2), `${where}: the two times and "to" share one row`);
    assert(from.right <= m.to.left + 1 && m.to.right <= until.left + 1, `${where}: "to" sits between the two times`);
    assert(near(from.right - from.left, until.right - until.left), `${where}: both times are one width`);
    assert(near(m.badge.height, m.page.button.height), `${where}: the Enabled badge is ${m.badge.height}px tall`);
    assert(near(m.remove.height, m.page.button.height) && near(m.remove.right - m.remove.left, m.remove.height), `${where}: the remove button is a ${m.page.button.height}px square`);
    if (width < 640) assert(from.top >= m.quietLabel.bottom - 1, `${where}: the times sit under the "Quiet hours" label`);
    const on = m.chips.find((chip) => chip.label === 'Chat');
    const off = m.chips.find((chip) => chip.label === 'Calendar');
    assert.notEqual(on.background, off.background, `${where}: an on chip and an off chip have different fills`);
    assert.notEqual(on.color, off.color, `${where}: and different text colours`);
    assert.deepEqual([on.pressed, off.pressed], ['true', 'false'], `${where}: and say so (aria-pressed)`);
  }
  return `every control ${m.page.button.height}px, like the page's buttons; text ${m.page.button.font}${m.times.length ? `, times ${m.times[0].font}` : ''}`;
}

// ---- Checks, screenshots, captions ------------------------------------------------------------------------------------
const summaryFile = path.join(output, 'summary.json');
const beforeFile = path.join(output, 'before.json');
const checks = [];
const consoleErrors = [];
const videos = [];
let shots = 0;
const CONSOLE_ALLOWED = [
  { pattern: /Failed to load resource: the server responded with a status of 401/, reason: 'A page asking who it is before its sign-in token is read; the app then carries on signed in.' },
];

async function check(title, page, fn) {
  const entry = { id: checks.length + 1, phase, title, status: 'pass', detail: '', shots: [] };
  checks.push(entry);
  try {
    entry.detail = (await fn(entry)) ?? '';
    console.log(`[PASS] ${title}${entry.detail ? ` - ${entry.detail}` : ''}`);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error);
    console.log(`[FAIL] ${title} - ${entry.error}`);
    if (page) await page.screenshot({ path: path.join(output, `FAILED-${phase}-${entry.id}.png`) }).catch(() => undefined);
  }
}

function paintCaption({ text, small }) {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.style.cssText = `position:fixed;left:50%;bottom:${small ? 8 : 14}px;transform:translateX(-50%);z-index:2147483647;max-width:94vw;`
      + `padding:${small ? '6px 10px' : '8px 16px'};border-radius:8px;background:#1f2937;color:#fff;font:600 ${small ? 12 : 15}px system-ui,sans-serif;`
      + 'box-shadow:0 4px 14px rgba(0,0,0,.35);pointer-events:none;text-align:center';
    document.documentElement.appendChild(bar);
  }
  bar.textContent = text;
}

function watch(page, name) {
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    const allowed = CONSOLE_ALLOWED.find((entry) => entry.pattern.test(text));
    consoleErrors.push({ phase, context: name, text: text.slice(0, 400), allowed: allowed ? allowed.reason : null });
  });
  page.on('pageerror', (error) => consoleErrors.push({ phase, context: name, text: `uncaught: ${String(error.message).slice(0, 400)}`, allowed: null }));
}

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), undefined, { timeout: 60_000 });
  await page.locator('#login-email').fill(fixture.owner.email);
  await page.locator('#login-password').fill(fixture.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 60_000 });
  await page.locator('main').first().waitFor({ state: 'visible', timeout: 60_000 });
}

/** A browser context that answers the card's questions with the stand-ins of `shown.state`. */
async function newContext(browser, viewport, extra = {}) {
  const context = await browser.newContext({ viewport, ...extra });
  const shown = { state: STATES.ready };
  await context.addInitScript(standIns);
  await context.route('**/api/push/status', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(shown.state.status) }));
  return { context, shown };
}

/** Saves the person's real preferences for the state, then loads Settings, Profile with the state's stand-ins. */
async function show(page, shown, stateName, theme) {
  const state = STATES[stateName];
  shown.state = state;
  const saved = await page.evaluate(async ({ api, push, card }) => {
    localStorage.setItem('evidence-card-state', JSON.stringify(card));
    const response = await fetch(`${api}/api/auth/me`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${localStorage.getItem('deft-access-token')}` },
      body: JSON.stringify({ notification_preferences: { push } }),
    });
    return response.status;
  }, { api: apiBase, push: state.push, card: { theme, permission: state.permission, subscribed: state.subscribed, endpoint: ENDPOINT } });
  assert.equal(saved, 200, `saving the preferences of "${state.title}" answered ${saved}`);
  await page.goto(`${base}/settings/profile`, { waitUntil: 'domcontentloaded' });
  // The page opens on its Identity section; the card is in "Availability & notifications".
  await page.getByRole('button', { name: 'Availability & notifications', exact: true }).click();
  const card = page.locator('.rounded-xl', { has: page.locator('h4', { hasText: 'Browser notifications' }) }).last();
  await card.waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForFunction((name) => document.documentElement.classList.contains(name), theme, { timeout: 30_000 });
  if (state.waitFor) await card.getByText(state.waitFor).first().waitFor({ state: 'visible', timeout: 30_000 });
  else await card.getByRole('button', { name: 'Enable', exact: true }).and(page.locator(':enabled')).waitFor({ state: 'visible', timeout: 30_000 });
  await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.evaluate(() => document.fonts.ready);
  await sleep(300);
  return card;
}

async function cardShot(card, name) {
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${phase}-${name}.png`;
  await card.screenshot({ path: path.join(output, file) });
  return file;
}

async function videoSeconds(file) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', file, '-f', 'null', '-'], { maxBuffer: 32 * 1024 * 1024 });
  const last = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].at(-1);
  assert(last, 'ffmpeg reported no time for the recording');
  return Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 10) / 10;
}

// ---- The run ----------------------------------------------------------------------------------------------------------
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const beforeData = phase === 'after' ? JSON.parse(await readFile(beforeFile, 'utf8')) : { shots: {}, measured: {} };
try {
  let signedIn;
  for (const [viewportName, viewport] of Object.entries(VIEWPORTS)) {
    const { context, shown } = await newContext(browser, viewport, signedIn ? { storageState: signedIn } : {});
    const page = await context.newPage();
    watch(page, viewportName);
    if (!signedIn) {
      await signIn(page);
      signedIn = await context.storageState();
    } else {
      await page.goto(`${base}/settings`, { waitUntil: 'domcontentloaded' });
    }
    for (const theme of THEMES) {
      // Before: only the state with every control, for the pairs. After: every state, measured and asserted.
      for (const stateName of phase === 'before' ? ['enabled'] : Object.keys(STATES)) {
        const name = `${viewportName}-${theme}-${stateName}`;
        const what = phase === 'before'
          ? `before (master): the card ${STATES[stateName].title}, ${viewportName}, ${theme}`
          : `the card ${STATES[stateName].title} (stand-in answers), ${viewportName} ${viewport.width}x${viewport.height}, ${theme}: one control size, matching the page`;
        await check(what, page, async (entry) => {
          const card = await show(page, shown, stateName, theme);
          const m = await page.evaluate(measure, CHIPS);
          const file = await cardShot(card, name);
          entry.shots.push(file);
          if (phase === 'before') {
            beforeData.shots[name] = file;
            beforeData.measured[name] = sizes(m);
            return `as it is on master: ${sizes(m)}; page buttons ${m.page.button.height}px/${m.page.button.font}`;
          }
          return assertLayout(m, `${viewportName} ${theme}`, stateName, viewport.width);
        });
      }
    }
    await context.close();
  }

  if (phase === 'before') {
    beforeData.sha = process.env.DEFT_EVIDENCE_BEFORE_SHA ?? null;
    await writeFile(beforeFile, JSON.stringify(beforeData, null, 2));
  } else {
    // The before/after pairs: master's card beside this branch's, same state, same width, same theme.
    const pairPage = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    for (const viewportName of Object.keys(VIEWPORTS)) {
      for (const theme of THEMES) {
        const name = `${viewportName}-${theme}-enabled`;
        await check(`before/after pair: master beside this branch, ${viewportName}, ${theme}`, pairPage, async (entry) => {
          const beforeShot = beforeData.shots[name];
          const afterShot = checks.find((item) => item.phase === 'after' && item.shots.some((file) => file.endsWith(`-after-${name}.png`)))?.shots[0];
          assert(beforeShot && afterShot, `both screenshots of ${name} exist`);
          const data = async (file) => `data:image/png;base64,${(await readFile(path.join(output, file))).toString('base64')}`;
          const dark = theme === 'dark';
          await pairPage.setContent(`<!doctype html><html><body style="margin:0;padding:24px;background:${dark ? '#0e0e10' : '#ffffff'};color:${dark ? '#f3f3f5' : '#1c1c1e'};font:600 15px system-ui,sans-serif">
            <div id="pair" style="display:inline-flex;gap:32px;align-items:flex-start">
              <div><div style="margin-bottom:10px">Before: master ${String(beforeData.sha ?? '').slice(0, 9)}</div><img src="${await data(beforeShot)}"></div>
              <div><div style="margin-bottom:10px">After: this branch</div><img src="${await data(afterShot)}"></div>
            </div></body></html>`);
          await pairPage.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0));
          const file = `pair-${name}.png`;
          await pairPage.locator('#pair').screenshot({ path: path.join(output, file) });
          entry.shots.push(file);
          return `before: ${beforeData.measured[name]}`;
        });
      }
    }
    await pairPage.close();

    // One continuous video at phone width, through the four states, light and then dark.
    const slow = await chromium.launch({ headless: true, slowMo: SLOW_MO });
    const viewport = VIEWPORTS.phone;
    const { context, shown } = await newContext(slow, viewport, {
      storageState: signedIn, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
      recordVideo: { dir: path.join(output, 'videos-raw'), size: viewport },
    });
    const page = await context.newPage();
    watch(page, 'phone-video');
    const opened = Date.now();
    let heldAtEndMs = null;
    await check('video at 390px: the four states in light, then the four in dark, each asserted as it is shown', page, async () => {
      await page.goto(`${base}/settings`, { waitUntil: 'domcontentloaded' });
      const steps = THEMES.flatMap((theme) => Object.keys(STATES).map((stateName) => [stateName, theme]));
      let number = 0;
      for (const [stateName, theme] of steps) {
        number += 1;
        await show(page, shown, stateName, theme);
        await page.evaluate(paintCaption, { text: `${number}. ${STATES[stateName].title}, ${theme} (stand-in answers)`, small: true });
        assertLayout(await page.evaluate(measure, CHIPS), `video step ${number}`, stateName, viewport.width);
        await sleep(HOLD_IN_VIDEO);
      }
      heldAtEndMs = Math.max(HOLD, 31_000 - (Date.now() - opened));
      await sleep(heldAtEndMs);
      return `${steps.length} states shown`;
    });
    const video = page.video();
    await context.close();
    await slow.close();
    const entry = { file: 'videos/phone-states.webm', lastStateHeldMs: heldAtEndMs };
    videos.push(entry);
    await check('the video is one continuous recording of 30 to 60 seconds and under 10 MB', null, async () => {
      await mkdir(path.join(output, 'videos'), { recursive: true });
      await rename(await video.path(), path.join(output, entry.file));
      entry.bytes = (await stat(path.join(output, entry.file))).size;
      entry.megabytes = Math.round(entry.bytes / 104857.6) / 10;
      entry.seconds = await videoSeconds(path.join(output, entry.file));
      assert(entry.seconds >= 30 && entry.seconds <= 60, `${entry.file} is ${entry.seconds} s`);
      assert(entry.bytes < 10 * 1024 * 1024, `${entry.file} is ${entry.megabytes} MB`);
      return `${entry.seconds} s, ${entry.megabytes} MB`;
    });
  }
} finally {
  await browser.close();
}

await check(`no console error and no uncaught page error in the ${phase} phase, other than the allowed ones`, null, async () => {
  const refused = consoleErrors.filter((entry) => !entry.allowed);
  assert.equal(refused.length, 0, refused.map((entry) => `${entry.context}: ${entry.text}`).join(' | '));
  return `${consoleErrors.length} recorded, all on the allow-list`;
});

// The before phase's checks are kept and the after phase's are added to them.
const earlier = phase === 'after' ? JSON.parse(await readFile(summaryFile, 'utf8')) : { checks: [], consoleErrors: [] };
const all = [...earlier.checks, ...checks].map((entry, index) => ({ ...entry, id: index + 1 }));
const failed = all.filter((entry) => entry.status !== 'pass').length;
await writeFile(summaryFile, JSON.stringify({
  title: 'Browser notifications card: one control size (#723)',
  commit: process.env.DEFT_EVIDENCE_HEAD_SHA ?? null,
  featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA ?? null,
  before: process.env.DEFT_EVIDENCE_BEFORE_SHA ?? beforeData.sha ?? null,
  build: 'next build --webpack, served by next start (production builds of master and of this branch), a real API, one made-up person',
  standIns: [
    'GET /api/push/status is answered by the script (configured or not, and the registered devices).',
    'The browser\'s notification permission is set by the script (default, granted, denied).',
    '"This browser is a registered device" is a stand-in push subscription.',
    'The person\'s preferences (enabled, channels, quiet hours) are real: saved through PATCH /api/auth/me.',
  ],
  phasesRun: [...new Set(all.map((entry) => entry.phase))],
  totals: { checks: all.length, passed: all.length - failed, failed },
  // Both phases must have run for the pack to be complete.
  allPassed: failed === 0 && phase === 'after',
  knownLimits: [
    'The card\'s states are stand-ins, labelled as such in the captions: a browser on CI has no push service. The layout is the real page of the real build.',
    'Enabling, sending a test notification and removing a device are not exercised: they need a real push subscription. Their handlers are unchanged.',
    'Under 768px the two times are 16px text (the rule that stops iOS zooming on focus) inside the same 36px height as the 12px buttons and chips.',
    'The "before" screenshots are of master at the commit named in `before`.',
  ],
  checks: all, videos: [...(earlier.videos ?? []), ...videos], consoleErrors: [...earlier.consoleErrors, ...consoleErrors],
}, null, 2));
console.log(`\n${phase}: ${checks.filter((entry) => entry.status === 'pass').length} of ${checks.length} checks passed.`);
if (checks.some((entry) => entry.status !== 'pass')) process.exitCode = 1;
