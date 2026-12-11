import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The production ClipRecorder, recording from Chromium's fake microphone. The
// upload is caught in the page: what the recorder sends is what the server stores.
async function recorderScript() {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ClipRecorder} from './src/components/clip-recorder';
      window.uploads = [];
      window.finished = [];
      window.cancelled = 0;
      window.fetch = async (url, options) => {
        if (String(url).endsWith('/api/clips') && options?.body instanceof FormData) {
          window.uploads.push(Object.fromEntries(options.body.entries()));
          return new Response(JSON.stringify({id: 'clip-1', message_id: 'msg-1'}), {headers: {'content-type': 'application/json'}});
        }
        return new Response('{}', {status: 404});
      };
      function Harness() {
        const [open, setOpen] = React.useState(true);
        // A new callback each render, as the chat composer passes one.
        if (!open) return <p>Composer</p>;
        return <ClipRecorder spaceId="s1" contextType="space" contextId="s1"
          onComplete={(clipId, messageId) => { window.finished.push([clipId, messageId]); setOpen(false); }}
          onCancel={() => { window.cancelled += 1; setOpen(false); }} />;
      }
      createRoot(document.getElementById('root')).render(<Harness />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@': path.join(web, 'src') },
  });
  return result.outputFiles[0].text;
}

async function launch() {
  return chromium.launch({ headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

async function mount(browser, js) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'] });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.addScriptTag({ content: js });
  return { context, page, errors };
}

test('a voice message is sent with the length that was recorded', async () => {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js);
    try {
      // The timer on the recording bar reaches 0:03, then the person taps Send.
      await page.getByText('0:03', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Send voice message' }).click();
      await page.getByText('Composer', { exact: true }).waitFor();
      const uploads = await page.evaluate(() => window.uploads);
      assert.equal(uploads.length, 1);
      const seconds = Number(uploads[0].duration);
      assert.ok(seconds >= 3 && seconds <= 4, `sent ${uploads[0].duration} seconds for a 3-second recording`);
      assert.deepEqual(await page.evaluate(() => window.finished), [['clip-1', 'msg-1']]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

test('a cancelled recording is never sent', async () => {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js);
    try {
      await page.getByText('0:02', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Cancel recording' }).click();
      await page.getByText('Composer', { exact: true }).waitFor();
      // Give a stopped recorder time to deliver its last data and stop event.
      await page.waitForTimeout(1500);
      assert.deepEqual(await page.evaluate(() => window.uploads), []);
      assert.equal(await page.evaluate(() => window.cancelled), 1);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});
