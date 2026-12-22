import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';
import { tapFaults } from '../../test/mounted/tap-area';
import { customTones, keptForm } from '@/lib/custom-highlight';
import { HIGHLIGHT_STORAGE_KEY, SESSION_STORAGE_KEY, THEME_FIRST_PAINT_SCRIPT, THEME_STORAGE_KEY } from '@/lib/theme-first-paint';

// The accent colour in a browser (171): a colour of one's own before any script file has run, the picker under a real
// mouse, finger and keyboard, and where things end up on a wide screen and a phone. The page is the real one, with the
// real save flow; only the server is made up. appearance-form.test.tsx holds what the page says and does.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
/** The standard colour's button fill in light, and on paper in any mode. */
const VIOLET = '#5F4FD1';
const TOKEN = `h.${Buffer.from(JSON.stringify({ id: 'u1', org_id: 'o1', sid: 's1' })).toString('base64url')}.s`;

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AppearanceForm } from './src/app/(app)/settings/appearance/appearance-form';
import { ThemeProvider } from './src/components/theme-provider';
import { api } from './src/lib/api';
import { adoptAppearanceFor } from './src/lib/appearance-sync';
api.setTokens(${JSON.stringify(TOKEN)}, ${JSON.stringify(TOKEN)});
adoptAppearanceFor('u1', window.__account);
createRoot(document.getElementById('root')).render(createElement(ThemeProvider, null, createElement(AppearanceForm)));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/settings/appearance', 'src/components/status-mark.tsx']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: `var process = { env: { NODE_ENV: "test", NEXT_PUBLIC_API_URL: "${ORIGIN}" } };` },
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Look = { mode?: 'light' | 'dark' | 'system'; device?: 'light' | 'dark'; accent?: string; at?: string; notFound?: boolean; held?: boolean };

/**
 * A page as the server sends it, with what this browser has kept, and no script file yet. `held`: its clock can be
 * stopped, so that a slow machine is not taken for a person who paused.
 */
async function firstPaint(t: any, { mode = 'light', device = 'light', accent, at = '/settings/appearance', notFound = false, held = false }: Look, options: object = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: device, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  if (held) await page.clock.install();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  const sent: any[] = [];
  let rev = 1;
  await page.route('**/*', async (route: any) => {
    const request = route.request();
    if (!request.url().includes('/api/')) {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><script>${THEME_FIRST_PAINT_SCRIPT}</script>`
        + `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\nbody{margin:0}</style></head><body>${notFound ? '<div data-default-highlight></div>' : ''}`
        + '<div id="root"><span data-probe style="background: var(--accent-fill); border-color: var(--accent-subtle)">x</span></div></body></html>' });
    }
    const body = request.postDataJSON();
    sent.push(body);
    rev += 1;
    return route.fulfill({ json: { mode: body.mode ?? null, accent: body.accent ?? null, rev } });
  });
  const kept: Record<string, string> = { [THEME_STORAGE_KEY]: mode, [SESSION_STORAGE_KEY]: TOKEN, ...(accent && { [HIGHLIGHT_STORAGE_KEY]: accent }) };
  await page.addInitScript((entries: Record<string, string>) => { for (const [key, value] of Object.entries(entries)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value); }, kept);
  await page.goto(`${ORIGIN}${at}`);
  return { page, errors, sent };
}

const hex = (rgb: string) => `#${rgb.match(/\d+/g)!.slice(0, 3).map((v) => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const styleOf = (locator: any, name: string) => locator.evaluate((el: Element, property: string) => getComputedStyle(el).getPropertyValue(property), name);
const fillOf = async (locator: any) => hex(await styleOf(locator, 'background-color'));

/** Settings → Appearance, running, with the account's colour. */
async function openForm(t: any, accent: string, look: Look = {}, options: object = {}) {
  const f = await firstPaint(t, look, options);
  await f.page.evaluate((account: object) => Object.assign(window, { __account: account }), { mode: look.mode ?? 'light', accent, rev: 1 });
  await f.page.addScriptTag({ content: js });
  await f.page.getByRole('heading', { name: 'Accent colour' }).waitFor();
  return { ...f, square: f.page.getByRole('slider', { name: 'Saturation and brightness' }), hue: f.page.getByRole('slider', { name: 'Hue' }),
    field: f.page.getByRole('textbox', { name: 'HEX' }), button: f.page.getByText('New task', { exact: true }) };
}

const OWN = '#138CCE';
for (const [mode, device, theme] of [['light', 'dark', 'light'], ['dark', 'light', 'dark'], ['system', 'light', 'light'], ['system', 'dark', 'dark']] as const) {
  test(`before any script file, a colour of one's own is right: ${mode} chosen, ${device} device`, async (t) => {
    const tones = customTones(OWN);
    const { page, errors } = await firstPaint(t, { mode, device, accent: keptForm(OWN) });
    const probe = page.locator('[data-probe]');
    assert.equal(await fillOf(probe), tones[`--own-${theme}-fill`]);
    assert.equal(hex(await styleOf(probe, 'border-top-color')), tones[`--own-${theme}-soft`]);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await fillOf(probe), VIOLET, 'paper keeps the standard colour');
    assert.deepEqual(errors, []);
  });
}

for (const [what, look] of [
  ['a public page', { accent: keptForm(OWN), at: '/login' }],
  ['an unknown address', { accent: keptForm(OWN), notFound: true }],
  ['a kept value that is not only HEX codes', { accent: `${OWN} ${'url(//x) '.repeat(10).trim()}` }],
  ['a HEX without its ten values', { accent: OWN }],
] as const) {
  test(`${what} is in the standard colour from the first paint`, async (t) => {
    const { page, errors } = await firstPaint(t, look);
    assert.equal(await fillOf(page.locator('[data-probe]')), VIOLET);
    // The same person, on a page and with a value that do show it: what is looked at above is not the sign-in missing.
    const usual = await firstPaint(t, { accent: keptForm(OWN) });
    assert.notEqual(await fillOf(usual.page.locator('[data-probe]')), VIOLET);
    assert.deepEqual(errors, []);
  });
}

const rowsOf = (page: any) => page.locator('label[title]').evaluateAll((all: Element[]) => {
  const rows = new Map<number, number>();
  for (const el of all) { const y = Math.round(el.getBoundingClientRect().top); rows.set(y, (rows.get(y) ?? 0) + 1); }
  return [...rows.values()];
});
const overflow = (page: any) => page.evaluate(() => [...document.querySelectorAll('#root *')].filter((el) => !el.classList.contains('sr-only') && el.getBoundingClientRect().right > window.innerWidth + 0.5).map((el) => el.outerHTML.slice(0, 80)));

test('on a wide screen the twelve swatches are one row, with the picker beside the preview', async (t) => {
  const { page, square, field, button, errors } = await openForm(t, OWN);
  assert.deepEqual(await rowsOf(page), [12]);
  const [picker, preview] = [await page.locator('[data-picker]').boundingBox(), await button.boundingBox()];
  assert.ok(preview.x > picker.x + picker.width && preview.y < picker.y + picker.height, 'side by side');
  assert.ok((await square.boundingBox()).height >= 100);
  const [own, shown] = await Promise.all(['Custom colour', 'Preview'].map((name) => page.getByRole('heading', { name, exact: true }).boundingBox()));
  assert.ok(Math.abs(own.y - shown.y) < 1, 'their headings are on one line');
  await field.fill('#12');
  await page.keyboard.press('Enter');
  const red = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--error)';
    return getComputedStyle(probe).color;
  });
  assert.equal(await styleOf(page.getByRole('alert'), 'color'), red, 'the message looks like one');
  assert.deepEqual(errors, []);
});

for (const width of [320, 390]) {
  test(`${width} px: six swatches in a row, the picker above the preview, and 44 px to press`, async (t) => {
    const { page, square, hue, field, button, errors } = await openForm(t, OWN, {}, { viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
    assert.deepEqual(await rowsOf(page), [6, 6]);
    assert.deepEqual(await tapFaults(page.locator('label[title]')), []);
    const picker = await page.locator('[data-picker]').boundingBox();
    assert.ok((await button.boundingBox()).y > picker.y + picker.height, 'one above the other');
    for (const [name, control] of Object.entries({ square, hue, field, close: page.getByRole('button', { name: 'Close custom colour' }) })) {
      const box = await control.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `${name} is ${box.width} by ${box.height}`);
    }
    assert.deepEqual(await overflow(page), []);
    assert.deepEqual(errors, []);
  });
}

test('a mouse drag changes the app live, goes on outside the square, and is saved once', async (t) => {
  const { page, square, button, sent, errors } = await openForm(t, '#FF0000', { held: true });
  const box = await square.boundingBox();
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.mouse.move(box.x + box.width / 2, box.y + 10);
  await page.mouse.down();
  const seen = new Set<string>();
  for (let i = 0; i <= 20; i += 1) {
    await page.mouse.move(box.x + box.width / 2 + i * 12, box.y + 10 + i * 3);
    seen.add(await page.evaluate(() => document.documentElement.dataset.accent));
  }
  assert.ok(seen.size > 10, `${seen.size} colours on the way`);
  assert.equal(sent.length, 0, 'nothing is sent on the way');
  await page.mouse.up();
  await page.clock.resume();
  await page.getByText('Saved to your account.').waitFor();
  const last = [...seen].at(-1)!;
  assert.deepEqual(sent.map((body) => body.accent), [last]);
  await page.waitForTimeout(900);
  assert.equal(sent.length, 1);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  assert.equal(await fillOf(button), customTones(last as `#${string}`)['--own-light-fill']);
  // The next load opens in it, before any script file.
  await page.reload();
  assert.equal(await fillOf(page.locator('[data-probe]')), customTones(last as `#${string}`)['--own-light-fill']);
  assert.deepEqual(errors, []);
});

test('a finger drags the spot, not the page, and is saved once', async (t) => {
  const { page, square, sent, errors } = await openForm(t, '#FF0000', { held: true }, { viewport: { width: 390, height: 600 }, hasTouch: true, isMobile: true });
  await square.scrollIntoViewIfNeeded();
  const scrolled = () => page.evaluate(() => document.querySelector('#root > div')!.scrollTop + window.scrollY);
  const before = await scrolled();
  const box = await square.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const at = (x: number, y: number) => [{ x: Math.round(box.x + x), y: Math.round(box.y + y) }];
  await page.clock.pauseAt(Date.now() + 60_000);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(40, 110) });
  for (let i = 1; i <= 12; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(40 + i * 10, 110 - i * 8) });
    await page.waitForTimeout(16);
  }
  assert.notEqual(await page.evaluate(() => document.documentElement.dataset.accent), '#FF0000');
  assert.equal(sent.length, 0);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.clock.resume();
  await page.getByText('Saved to your account.').waitFor();
  await page.waitForTimeout(900);
  assert.equal(sent.length, 1);
  assert.equal(await scrolled(), before, 'the page stays where it was');
  assert.deepEqual(errors, []);
});

test('all of it by keyboard: into Custom, through the picker, out with Escape and in again with Space', async (t) => {
  const { page, square, hue, field, sent, errors } = await openForm(t, 'graphite');
  const custom = page.getByRole('radio', { name: 'Custom' });
  const focused = (locator: any) => locator.evaluate((el: Element) => el === document.activeElement);
  await page.getByRole('radio', { name: 'Graphite' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.ok(await custom.isChecked());
  assert.equal(await field.inputValue(), '#45413B');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.ok(await focused(square));
  assert.equal(await styleOf(square, 'outline-style'), 'solid', 'the ring shows');
  await page.keyboard.press('Shift+ArrowUp');
  assert.equal(await square.getAttribute('aria-valuetext'), 'Saturation 14%, brightness 37%');
  await page.keyboard.press('Tab');
  assert.ok(await focused(hue));
  assert.equal(await styleOf(hue, 'outline-style'), 'solid');
  const from = Number(await hue.inputValue());
  await page.keyboard.press('ArrowRight');
  assert.equal(await hue.inputValue(), String(from + 1));
  await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await hue.inputValue(), String(from + 11));
  await page.keyboard.press('Tab');
  assert.ok(await focused(field));
  await page.keyboard.press('Control+A');
  await page.keyboard.type('dc4d21');
  await page.keyboard.press('Enter');
  assert.equal(await field.inputValue(), '#DC4D21');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-picker]').count(), 0);
  assert.ok(await focused(custom));
  await page.keyboard.press('Space');
  assert.equal(await field.inputValue(), '#DC4D21');
  await page.waitForTimeout(900);
  assert.equal(sent.at(-1).accent, '#DC4D21');
  assert.ok(sent.length <= 4, `one save for each control that was left, not for each key: ${sent.length}`);
  assert.deepEqual(errors, []);
});

test('forced colours keep the colours that are the point, and the chosen one has a system ring', async (t) => {
  const { page, square, errors } = await openForm(t, 'rose', {}, { forcedColors: 'active' });
  const swatch = (name: string) => page.locator(`[data-swatch="${name}"]`);
  assert.equal(await fillOf(swatch('rose')), '#C73661');
  assert.equal(await styleOf(swatch('rose'), 'outline-style'), 'solid');
  assert.equal(await styleOf(swatch('jade'), 'outline-style'), 'none');
  assert.match(await styleOf(swatch('custom'), 'background-image'), /conic-gradient/);
  await swatch('custom').click();
  assert.match(await styleOf(square, 'background-image'), /linear-gradient/);
  assert.deepEqual(errors, []);
});
