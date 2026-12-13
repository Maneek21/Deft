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
async function recorderScript({ chat = false } = {}) {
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
      // ?formats=audio/mp4: a browser that records only these formats (Safari before 18.4
      // has no webm). ?formats=none: it records no sound. ?fail=<name>: the browser
      // answers the request for the microphone with that error.
      const query = new URLSearchParams(location.search);
      window.streams = [];
      const openMic = navigator.mediaDevices?.getUserMedia.bind(navigator.mediaDevices);
      if (openMic) navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (query.get('fail')) throw new DOMException('refused', query.get('fail'));
        const stream = await openMic(constraints);
        window.streams.push(stream);
        return stream;
      };
      if (query.get('formats')) {
        const formats = query.get('formats').split(',');
        window.MediaRecorder = class {
          static isTypeSupported(type) { return formats.includes(type.split(';')[0]); }
          constructor(stream, options) {
            const type = options?.mimeType;
            if (type && !window.MediaRecorder.isTypeSupported(type)) throw new DOMException('mimeType is not supported', 'NotSupportedError');
            this.mimeType = type; this.state = 'inactive'; window.recorders.push(this);
          }
          start() { if (query.get('start') === 'fails') throw new DOMException('cannot start', 'UnknownError'); this.state = 'recording'; }
          stop() {
            this.state = 'inactive';
            this.ondataavailable?.({data: new Blob(['sound'], {type: this.mimeType})});
            setTimeout(() => this.onstop?.(), 0);
          }
        };
      }
      if (query.get('recorder') === 'missing') delete window.MediaRecorder;
      window.micOn = () => window.streams.some((s) => s.getTracks().some((t) => t.readyState === 'live'));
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
      ${chat ? "require('./test/mounted/defty-chat-harness');" : "createRoot(document.getElementById('root')).render(<Harness />);"}` },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  return result.outputFiles[0].text;
}

async function launch() {
  return chromium.launch({ headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

async function mount(browser, js, query = '', origin = 'http://127.0.0.1') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'] });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.goto(`${origin}/chat?space=s1${query}`);
  await page.addScriptTag({ content: js });
  return { context, page, errors };
}

test('opening Docs discards an active or pending voice message and returning to Chat does not restart it', async () => {
  const js = await recorderScript({ chat: true });
  const browser = await launch();
  try {
    for (const pending of [false, true]) {
      const { context, page, errors } = await mount(browser, js, pending ? '&hold=1' : '');
      try {
        const record = page.getByTitle('Record audio clip');
        await record.click();
        await page.getByRole('button', { name: 'Cancel recording' }).waitFor();
        if (!pending) await page.waitForFunction(() => window.micOn() && window.recorders.length === 1);

        await page.getByRole('tab', { name: 'Docs' }).click();
        await page.getByRole('button', { name: 'Cancel recording' }).waitFor({ state: 'detached' });
        if (pending) await page.evaluate(() => window.releaseMic());
        await page.waitForFunction(() => window.streams.length === 1 && !window.micOn());
        // Deliver the final stop event even if the browser hasn't dispatched it yet.
        await page.evaluate(() => window.recorders[0]?.onstop());
        await page.getByRole('tab', { name: 'Chat', exact: true }).click();
        await record.waitFor();
        assert.deepEqual(await page.evaluate(() => [window.streams.length, window.recorders.length, window.uploads.length]),
          [1, pending ? 0 : 1, 0]);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});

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

/** Mounts with `query`, runs `check`, and fails on any page error. */
async function withRecorder(query, check, origin) {
  const js = await recorderScript();
  const browser = await launch();
  try {
    const { context, page, errors } = await mount(browser, js, query, origin);
    try {
      await check(page);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  } finally { await browser.close(); }
}

test('a browser without webm records in the format it has, and the file is named after it', async () => {
  await withRecorder('&formats=audio/mp4', async (page) => {
    await page.getByText('0:01', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Send voice message' }).click();
    await page.getByText('Composer', { exact: true }).waitFor();
    const sent = await page.evaluate(() => ({ name: window.uploads[0].file.name, type: window.uploads[0].file.type, count: window.uploads.length }));
    assert.equal(sent.count, 1);
    assert.equal(sent.name, 'clip.mp4');
    assert.match(sent.type, /^audio\/mp4/);
    assert.equal(await page.evaluate(() => window.micOn()), false);
  });
});

for (const [label, query] of [['no format it can record', '&formats=none'], ['no recorder at all', '&recorder=missing']]) {
  test(`a browser with ${label} is told so, and the microphone is never asked for`, async () => {
    await withRecorder(query, async (page) => {
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.textContent(), /^This browser can’t record voice messages\./);
      assert.equal(await page.evaluate(() => window.streams.length), 0);
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await page.getByText('Composer', { exact: true }).waitFor();
    });
  });
}

test('on an address that is not secure, the message says so', async () => {
  await withRecorder('', async (page) => {
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.textContent(), /^Voice messages need a secure address\./);
  }, 'http://workspace.example.test');
});

test('each microphone problem is named for what it is', async () => {
  for (const [name, text] of [
    ['NotAllowedError', /^Microphone access denied\./],
    ['NotFoundError', /^No microphone was found\./],
    ['NotReadableError', /^Your microphone is in use by another app\./],
    ['AbortError', /^Recording couldn’t start\./],
  ]) {
    await withRecorder(`&fail=${name}`, async (page) => {
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.textContent(), text, name);
    });
  }
});

test('when recording cannot start after the microphone is on, the microphone is turned off again', async () => {
  await withRecorder('&formats=audio/webm&start=fails', async (page) => {
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.textContent(), /^Recording couldn’t start\./);
    assert.equal(await page.evaluate(() => window.streams.length), 1);
    assert.equal(await page.evaluate(() => window.micOn()), false, 'the microphone stays on');
  });
});
