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
      // Every recorder the page makes, so a test can end one as the browser would.
      window.recorders = [];
      const NativeRecorder = window.MediaRecorder;
      window.MediaRecorder = class extends NativeRecorder {
        constructor(...args) { super(...args); window.recorders.push(this); }
      };
      window.fetch = async (url, options) => {
        if (String(url).endsWith('/api/clips') && options?.body instanceof FormData) {
          window.uploads.push(Object.fromEntries(options.body.entries()));
          return new Response(JSON.stringify({id: 'clip-1', message_id: 'msg-1'}), {headers: {'content-type': 'application/json'}});
        }
        return new Response('{}', {status: 404});
      };
      // ?hold=1: the browser grants the microphone only when the test says so.
      if (new URLSearchParams(location.search).get('hold') === '1') {
        const grant = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        let release;
        const released = new Promise((resolve) => { release = resolve; });
        window.releaseMic = release;
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          await released;
          window.grantedStream = await grant(constraints);
          return window.grantedStream;
        };
      }
      function Harness() {
        const [open, setOpen] = React.useState(true);
        const [space, setSpace] = React.useState('s1');
        // A new callback each render, as the chat composer passes one.
        if (!open) return <p>Composer</p>;
        return <>
          <button onClick={() => setSpace('s2')}>Open another chat</button>
          <ClipRecorder spaceId={space} contextType="space" contextId={space}
            onComplete={(clipId, messageId) => { window.finished.push([clipId, messageId]); setOpen(false); }}
            onCancel={() => { window.cancelled += 1; setOpen(false); }} />
        </>;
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

async function mount(browser, js, query = '') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'] });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.goto(`http://127.0.0.1/chat?space=s1${query}`);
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
      // 3 when Send lands just after 0:03; up to 5 on a slow runner.
      assert.ok(seconds >= 3 && seconds <= 5, `sent ${uploads[0].duration} seconds for a 3-second recording`);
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

test('a voice message goes to the chat it was recorded in, even if the props change before Send', async () => {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js);
    try {
      await page.getByText('0:01', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Open another chat' }).click();
      await page.getByRole('button', { name: 'Send voice message' }).click();
      await page.getByText('Composer', { exact: true }).waitFor();
      const uploads = await page.evaluate(() => window.uploads);
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].space_id, 's1');
      assert.equal(uploads[0].context_id, 's1');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

test('a microphone granted after Cancel is released at once and nothing is recorded', async () => {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js, '&hold=1');
    try {
      await page.getByRole('button', { name: 'Cancel recording' }).click();
      await page.getByText('Composer', { exact: true }).waitFor();
      await page.evaluate(() => window.releaseMic());
      await page.waitForFunction(() => window.grantedStream !== undefined);
      await page.waitForFunction(() => window.grantedStream.getTracks().every((t) => t.readyState === 'ended'));
      await page.waitForTimeout(1500);
      assert.deepEqual(await page.evaluate(() => window.uploads), []);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

test('a recording the browser ends by itself is still sent, with its length', async () => {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js);
    try {
      await page.getByText('0:02', { exact: true }).waitFor();
      // The microphone goes away (a headset disconnects): the browser stops the recorder.
      await page.evaluate(() => window.recorders[0].stop());
      await page.getByText('Composer', { exact: true }).waitFor();
      const uploads = await page.evaluate(() => window.uploads);
      assert.equal(uploads.length, 1);
      const seconds = Number(uploads[0].duration);
      assert.ok(seconds >= 2 && seconds <= 4, `sent ${uploads[0].duration} seconds for a 2-second recording`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});
