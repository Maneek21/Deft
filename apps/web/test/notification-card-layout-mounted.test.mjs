import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// The Browser notifications card (Settings, Profile), mounted in Chromium with the real component and the real
// stylesheets: Tailwind's utilities, globals.css (including the rule that makes every input 16px under 768px so iOS
// doesn't zoom) and the Settings area's own stylesheet (a 40px minimum height for every input in Settings). The
// card sits in the containers the Profile page wraps it in, so it has the width it has on that page. Only the
// card's three data sources are stand-ins (test/mounted/notification-card-stubs.ts).
//
// What it holds the card to, at a desktop width and three phone widths (390, 360, 320), light and dark:
// - every button, chip and time input in the card is one height, the height of the page's own buttons;
// - each kind has one text size, and the buttons and chips have the page buttons' text size;
// - the action buttons have the page buttons' shape, and Pause alerts is a real secondary button;
// - the two quiet-hours times and "to" stay together on one row, under their label at phone width;
// - the card's title and description are the size of the page's row titles and descriptions;
// - nothing overflows sideways.

/** Files whose class names Tailwind must see, relative to src/app/globals.css. */
const SOURCES = [
  '../components/browser-notification-settings.tsx',
  '../../test/mounted/notification-card-harness.tsx',
].filter((file) => existsSync(path.join(web, 'src/app', file)));

async function assets() {
  const stubs = path.join(web, 'test/mounted/notification-card-stubs.ts');
  const result = await build({
    entryPoints: [path.join(web, 'test/mounted/notification-card-harness.tsx')],
    // An output folder name is needed because there are two outputs, the script and the Settings stylesheet
    // (a CSS module); nothing is written.
    bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { '@/lib/api': stubs, '@/lib/auth-context': stubs, '@/lib/browser-push': stubs, '@': path.join(web, 'src') },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);\n${SOURCES.map((file) => `@source "${file}";`).join('\n')}`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  const output = (extension) => result.outputFiles.find((file) => file.path.endsWith(extension)).text;
  return { js: output('.js'), css: `${css.css}
${output('.css')}` };
}

const APP_ENDPOINT = 'https://relay.example.test/v1/push/k1.abc';
const DEVICE = { id: 'd1', endpoint_hash: 'stub', device_name: 'Google Chrome', user_agent: null, last_used_at: null, created_at: '2026-01-01T00:00:00Z' };
const PUSH_ON = { enabled: true, email: false, chat: true, tasks: true, approvals: true, calendar: false, agents: true, quiet_hours: { enabled: true, start: '22:00', end: '08:00' } };
/** The card's states, as stand-in answers (no server, no push service). */
const STATES = {
  'enabled, one device, quiet hours on': { permission: 'granted', card: { configured: true, push: PUSH_ON, devices: [DEVICE], currentDeviceId: 'd1' } },
  'ready to enable': { permission: 'default', card: { configured: true, push: { enabled: false }, devices: [], currentDeviceId: null } },
  // Inside the phone app (lib/deft-app.ts): a stand-in for its bridge answers instead of the browser. The hash is that
  // of the endpoint the stand-in gives.
  'enabled, in the phone app': { app: 'granted', card: { configured: true, push: PUSH_ON, devices: [
    { ...DEVICE, endpoint_hash: createHash('sha256').update(APP_ENDPOINT).digest('hex'), device_name: 'iPhone app' }, { ...DEVICE, id: 'd2' }], currentDeviceId: null } },
  'ready to enable, in the phone app': { app: 'prompt', card: { configured: true, push: { enabled: false }, devices: [], currentDeviceId: null } },
  'not allowed, in the phone app': { app: 'denied', card: { configured: true, push: { enabled: false }, devices: [], currentDeviceId: null } },
};
const CHIPS = ['Email', 'Chat', 'Tasks', 'Approvals', 'Calendar', 'Agents'];

/** Everything the assertions need, measured in the page. */
function measure({ chipLabels, heading }) {
  const card = [...document.querySelectorAll('h4')].find((node) => node.textContent.trim() === heading).closest('.rounded-xl');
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
  const named = (label) => [...card.querySelectorAll('button')].find((node) => node.textContent.trim() === label);
  const present = (label) => { const node = named(label); return node ? box(node) : null; };
  const to = [...card.querySelectorAll('span')].find((node) => node.textContent.trim() === 'to');
  const quiet = [...card.querySelectorAll('label')].find((node) => node.textContent.includes('Quiet hours'));
  return {
    page: {
      button: box(document.querySelector('[data-page-button]')),
      rowTitle: box(document.querySelector('[data-page-row-title]')),
      rowDescription: box(document.querySelector('[data-page-row-description]')),
    },
    title: box(card.querySelector('h4')),
    description: box(card.querySelector('h4 + p')),
    actions: ['Enable', 'Send test', 'Pause alerts'].map(present).filter(Boolean),
    chips: chipLabels.map(present).filter(Boolean),
    times: [...card.querySelectorAll('input[type="time"]')].map(box),
    badge: card.querySelector('[data-enabled-badge]') ? box(card.querySelector('[data-enabled-badge]')) : null,
    remove: card.querySelector('button[aria-label="Remove device"]') ? box(card.querySelector('button[aria-label="Remove device"]')) : null,
    section: box(document.querySelector('[data-page-section]')),
    to: to ? box(to) : null,
    quietLabel: quiet ? box(quiet) : null,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    cardOverflow: card.scrollWidth - card.clientWidth,
  };
}

const near = (a, b, by = 1) => Math.abs(a - b) <= by;
const middle = (item) => (item.top + item.bottom) / 2;

test('Browser notifications card: one height, one text size per kind, the page\'s button shape, times on one row, no overflow', async (t) => {
  const { js, css } = await assets();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const [width, height] of [[1440, 960], [390, 844], [360, 740], [320, 640]]) {
      for (const theme of ['light', 'dark']) {
        for (const [stateName, state] of Object.entries(STATES)) {
          if (state.app && width > 390) continue;
          await t.test(`${width}x${height}, ${theme}, ${stateName}`, async () => {
            const page = await browser.newPage({ viewport: { width, height } });
            page.setDefaultTimeout(8000);
            const errors = [];
            page.on('pageerror', (error) => errors.push(error.message));
            try {
              await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
                `<!doctype html><html class="${theme}"><body style="margin:0"><div id="root"></div></body></html>` }));
              await page.goto('http://127.0.0.1/settings/profile');
              await page.evaluate(({ card, permission, app, endpoint }) => {
                window.__card = card;
                if (app) {
                  // A web view has none of the three, and must not need them.
                  delete window.Notification;
                  delete window.PushManager;
                  window.deftApp = { version: 1, platform: 'ios', call: async () => ({ permission: app, subscription: app === 'granted' ? { endpoint, keys: { p256dh: 'x', auth: 'y' } } : null }) };
                  return;
                }
                // The card asks the browser three things before it shows its controls; answer them here.
                Object.defineProperty(window, 'Notification', { configurable: true, value: { permission, requestPermission: async () => permission } });
                if (!('serviceWorker' in navigator)) Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {} });
                if (!('PushManager' in window)) Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} });
              }, { ...state, endpoint: APP_ENDPOINT });
              await page.addStyleTag({ content: css });
              await page.addScriptTag({ content: js });
              const enabled = stateName.startsWith('enabled');
              await page.getByRole('button', { name: enabled ? 'Send test' : 'Enable', exact: true }).waitFor();
              if (enabled) await page.locator('input[type="time"]').first().waitFor();
              if (state.app === 'granted') await page.locator('[data-enabled-badge]').waitFor();
              if (state.app === 'denied') await page.getByText('Notifications are off for Deft').waitFor();
              await page.evaluate(() => document.fonts.ready);
              // For a person to look at: set DEFT_CARD_SHOTS to a folder and each case leaves a screenshot there.
              if (process.env.DEFT_CARD_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_CARD_SHOTS, `${width}-${theme}-${stateName.replace(/[^a-z]+/g, "-")}.png`) });
              const heading = state.app ? 'Phone notifications' : 'Browser notifications';
              assert.deepEqual(await page.locator('h4').allTextContents(), [heading]);
              const m = await page.evaluate(measure, { chipLabels: CHIPS, heading });
              const where = `${width}px ${theme}`;

              // One height for every control in the card: the height of the page's own buttons.
              const controls = [...m.actions, ...m.chips, ...m.times];
              assert.equal(controls.length, enabled ? 10 : 1, `${where}: the controls of this state are on the page`);
              // Under 720 px the buttons and chips are slim (170); the two times are fields and keep 44 px there.
              for (const control of [...m.actions, ...m.chips]) {
                assert.ok(near(control.height, m.page.button.height), `${where}: "${control.label}" is ${control.height}px tall, the page's buttons are ${m.page.button.height}px`);
              }
              for (const time of m.times) {
                const expected = width <= 720 ? 44 : m.page.button.height;
                assert.ok(near(time.height, expected), `${where}: "${time.label}" is ${time.height}px tall, ${expected}px expected`);
              }
              // One text size per kind; buttons and chips take the page buttons' size.
              for (const control of [...m.actions, ...m.chips]) {
                assert.equal(control.font, m.page.button.font, `${where}: "${control.label}" text is ${control.font}, the page's buttons are ${m.page.button.font}`);
              }
              assert.equal(new Set(m.times.map((time) => time.font)).size <= 1, true, `${where}: both times have one text size`);
              // The action buttons have the page buttons' shape.
              for (const action of m.actions) {
                assert.equal(action.radius, m.page.button.radius, `${where}: "${action.label}" has the page buttons' corner radius`);
              }
              // The card's title and description are the size of the page's row titles and descriptions.
              assert.equal(m.title.font, m.page.rowTitle.font, `${where}: the card title is the size of a row title`);
              assert.deepEqual([m.description.font, m.description.lineHeight], [m.page.rowDescription.font, m.page.rowDescription.lineHeight], `${where}: the card description is the size of a row description`);
              // Nothing overflows sideways.
              assert.ok(m.pageOverflow <= 1, `${where}: the page overflows sideways by ${m.pageOverflow}px`);
              assert.ok(m.cardOverflow <= 1, `${where}: the card overflows sideways by ${m.cardOverflow}px`);

              if (enabled) {
                // Pause alerts is a real secondary button: bordered and filled, like Send test beside it.
                const [send, pause] = ['Send test', 'Pause alerts'].map((label) => m.actions.find((action) => action.label === label));
                assert.deepEqual([pause.border, pause.background], [send.border, send.background], `${where}: Pause alerts has the border and fill of Send test`);
                assert.notEqual(pause.border, '0px', `${where}: Pause alerts has a border`);
                // The two times and "to" share one row, in order, and never split.
                const [from, until] = m.times;
                assert.ok(near(middle(from), middle(until)) && near(middle(from), middle(m.to), 2), `${where}: the two times and "to" share one row (${[from.top, m.to.top, until.top].map(Math.round).join(', ')})`);
                assert.ok(from.right <= m.to.left + 1 && m.to.right <= until.left + 1, `${where}: "to" sits between the two times`);
                assert.ok(near(from.right - from.left, until.right - until.left), `${where}: both times are one width`);
                // From 390px up they have their fixed width; narrower, they shrink together and still fit.
                if (width >= 390) assert.ok(near(from.right - from.left, 112), `${where}: each time is its fixed 112px wide, not ${Math.round(from.right - from.left)}px`);
                assert.ok(until.right <= m.section.right, `${where}: the times stay inside the section`);
                // The Enabled badge has the box of the Enable button it replaces, and the remove button is a square of that height.
                assert.ok(near(m.badge.height, m.page.button.height), `${where}: the Enabled badge is ${m.badge.height}px tall`);
                // An icon button keeps its 44 px square where the buttons with words are slim (170).
                const square = width <= 720 ? 44 : m.page.button.height;
                assert.ok(near(m.remove.height, square) && near(m.remove.right - m.remove.left, m.remove.height), `${where}: the remove button is a ${square}px square`);
                // At phone width the times go on their own row, under the label.
                if (width < 640) assert.ok(from.top >= m.quietLabel.bottom - 1, `${where}: the times sit under the "Quiet hours" label`);
                // A chip that is on is told apart from one that is off, to the eye and to a screen reader.
                const on = m.chips.find((chip) => chip.label === 'Chat');
                const off = m.chips.find((chip) => chip.label === 'Email');
                assert.notEqual(on.background, off.background, `${where}: an on chip and an off chip have different fills`);
                assert.notEqual(on.color, off.color, `${where}: and different text colours`);
                assert.deepEqual([on.pressed, off.pressed], ['true', 'false'], `${where}: and say so (aria-pressed)`);
              }
              assert.deepEqual(errors, []);
            } finally { await page.close(); }
          });
        }
      }
    }
  } finally { await browser.close(); }
});

test('Email is among the kinds only where new mail can alert this person, and its choice is kept while hidden', async () => {
  const { js, css } = await assets();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const [mailAlerts, kinds] of [[true, CHIPS], [false, CHIPS.slice(1)]]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' }));
      await page.goto('http://127.0.0.1/settings/profile');
      await page.evaluate((card) => { window.__card = card; },
        { configured: true, push: { ...PUSH_ON, email: true }, devices: [DEVICE], currentDeviceId: 'd1', mailAlerts });
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: js });
      await page.getByRole('button', { name: 'Remove device' }).waitFor();
      assert.deepEqual(await page.locator('button[aria-pressed]').allInnerTexts(), kinds);
      await page.getByRole('button', { name: 'Tasks', exact: true }).click();
      await page.getByText('Preferences saved').waitFor();
      const { push } = await page.evaluate(() => window.__saved.notification_preferences);
      assert.deepEqual([push.tasks, push.email], [false, true]);
      await page.close();
    }
  } finally { await browser.close(); }
});
