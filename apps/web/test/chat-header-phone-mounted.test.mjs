import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real chat page, channel header included, mounted with the app's own
// responsive CSS. On a 390 px phone the notification picker must leave room
// for Catch Up and Knowledge, and it must still change the level.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

export async function buildHeaderAssets() {
  const result = await build({
    stdin: { contents: `import ${JSON.stringify(path.join(web, 'test/mounted/defty-chat-harness.tsx'))};`, resolveDir: web, loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent',
    // Huddles on, as in the release image: the huddle button shares the header.
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_FEATURE_HUDDLES': '"true"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? result.outputFiles[0].text;
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components";
      @source "../app/(app)/chat";`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  return { js, css: css.css };
}

// TESTS: the compile-only harness excludes everything below this marker.
let assets;
async function open(browser, width) {
  assets ??= buildHeaderAssets();
  const { js, css } = await assets;
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' })
    : route.abort());
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  const picker = page.getByRole('combobox', { name: 'Notifications for #launch' });
  await picker.waitFor();
  return { page, errors, picker };
}

let browser;
test.before(async () => {
  browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
test.after(async () => { await browser?.close(); });

const box = async (locator) => {
  const found = await locator.boundingBox();
  assert.ok(found, 'element is laid out');
  return found;
};

test('390 px: the picker is an icon, so Catch Up and Knowledge stay in view, and it still changes the level', async () => {
  const { page, errors, picker } = await open(browser, 390);
  try {
    const pill = picker.locator('xpath=..');
    const strip = picker.locator('xpath=ancestor::div[contains(@class,"overflow-x-auto")][1]');
    const view = await box(strip);
    const pillBox = await box(pill);
    assert.ok(pillBox.width <= 60, `the phone picker is an icon pill, not ${Math.round(pillBox.width)} px`);
    assert.ok(pillBox.height >= 44, 'the picker keeps a 44 px tap target');
    const selectBox = await box(picker);
    assert.ok(selectBox.width >= pillBox.width - 2 && selectBox.height >= pillBox.height - 2,
      'a tap anywhere on the pill opens the picker');
    // The strip fades its last 24 px; both buttons sit fully before the fade.
    for (const name of ['Catch up on this space', 'Open knowledge panel']) {
      const button = await box(page.getByRole('button', { name, exact: true }));
      assert.ok(button.x >= view.x && button.x + button.width <= view.x + view.width - 24,
        `${name} is in view (right edge ${Math.round(button.x + button.width)} of ${Math.round(view.x + view.width - 24)})`);
    }
    assert.equal(await strip.evaluate((el) => el.scrollLeft), 0);

    await picker.selectOption('mentions');
    await page.waitForFunction(() => window.__deftApiCalls.some((call) => call.method === 'PATCH'
      && call.path === '/api/spaces/s1/notification-level'));
    assert.equal(await picker.inputValue(), 'mentions');
    assert.equal(await pill.locator('[data-level-mark]').textContent(), '@', 'the pill shows that only mentions come through');
    await picker.selectOption('nothing');
    await page.getByRole('combobox', { name: 'Notifications for #launch' }).waitFor();
    assert.equal(await pill.locator('[data-level-mark]').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test('1280 px: the picker still shows its words', async () => {
  const { page, errors, picker } = await open(browser, 1280);
  try {
    assert.equal(await picker.evaluate((el) => getComputedStyle(el).opacity), '1');
    assert.ok((await box(picker)).width > 60, 'the desktop picker shows the chosen level in words');
    assert.equal(await picker.evaluate((el) => el.selectedOptions[0].textContent), 'All messages');
    assert.equal(await picker.locator('xpath=..').locator('[data-level-mark]').count(), 0, 'no phone mark on desktop');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});
