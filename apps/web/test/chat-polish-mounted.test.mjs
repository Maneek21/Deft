import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// A 1x1 PNG: the picture a made-up person attached to a thread reply.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// The production ThreadPanel and HuddleOverlay, mounted against the test api.
async function bundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'chat-context', setup(b) {
      b.onResolve({ filter: /^@\/lib\/chat-context$/ }, () => ({ path: 'chat-context', namespace: 'stub' }));
      // protected-file.ts reaches the api client as './api'; give it the test api too.
      b.onResolve({ filter: /^\.\/api$/ }, (args) => path.dirname(args.importer) === path.join(web, 'src', 'lib')
        ? { path: path.join(web, 'test/mounted/deft-api.ts') } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'ts', contents:
        `export const useChatContext = () => ({ spaces: [{ id: 's1', name: 'launch', type: 'public' }], orgMembers: [] });` }));
    } }],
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

const threadScript = () => bundle(`import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {ThreadPanel} from './src/components/thread-panel';
  import {THREAD_ROOT, THREAD_REPLY} from './test/mounted/deft-chat-fixtures';
  import {api} from '@/lib/api';
  const png = Uint8Array.from(atob('${PNG}'), (c) => c.charCodeAt(0));
  const originalFetch = api.fetch;
  api.fetch = async (url, options) => url.startsWith('/api/files/')
    ? new Response(new Blob([png], {type: 'image/png'}), {headers: {'content-type': 'image/png'}})
    : originalFetch(url, options);
  const reply = {...THREAD_REPLY, files: [
    {id: 'f-photo', url: '/api/files/f-photo', name: 'site-photo.png', type: 'image/png', size: 2048},
    {id: 'f-brief', url: '/api/files/f-brief', name: 'brief.pdf', type: 'application/pdf', size: 4096},
  ]};
  const second = {...THREAD_ROOT, id: 't2', content: 'Second thread', files: []};
  window.__deftApiOverride = (method, bare) => method !== 'GET' ? undefined
    : bare === '/api/messages/t1/thread' ? {body: {parent: THREAD_ROOT, replies: [reply]}}
    : bare === '/api/messages/t2/thread' ? {body: {parent: second, replies: []}} : undefined;
  window.threadClosed = 0;
  function Harness() {
    const [parent, setParent] = React.useState(THREAD_ROOT);
    window.showThread = (id) => setParent(id === 't2' ? second : THREAD_ROOT);
    return <ThreadPanel parentMessage={parent} spaceId="s1" onClose={() => { window.threadClosed += 1; }} />;
  }
  createRoot(document.getElementById('root')).render(<Harness />);`);

const huddleScript = () => bundle(`import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {HuddleOverlay} from './src/components/huddle-overlay';
  window.left = 0; window.toggledMute = 0;
  createRoot(document.getElementById('root')).render(
    <HuddleOverlay huddleId="h1" spaceId="s1" muted={false} duration={65} expanded speakingMap={new Map()} connection="connected" selfUserId={null} cameraOn={false} localVideo={null} remoteVideos={new Map()} onToggleCamera={() => {}}
      participants={[{user_id: 'u-priya', user_name: 'Priya Shah', muted: false}]}
      onToggleMute={() => { window.toggledMute += 1; }} onToggleExpanded={() => {}} onLeave={() => { window.left += 1; }} />);`);

async function mount(browser, js, width, height, { signedIn = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' }));
  await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
  // The thread panel listens for live changes only for a signed-in person.
  if (signedIn) await page.evaluate(() => localStorage.setItem('deft-access-token', 'mounted-test'));
  await page.addScriptTag({ content: js });
  return { page, errors };
}

async function launch() {
  return chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

test('a picture in a thread reply shows in place and opens full size; other files stay downloads', async (t) => {
  const js = await threadScript();
  const browser = await launch();
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await t.test(`${width}x${height}`, async () => {
        const { page, errors } = await mount(browser, js, width, height);
        try {
          const picture = page.getByRole('img', { name: 'site-photo.png' });
          await picture.waitFor();
          assert.equal(await picture.evaluate((img) => img.complete && img.naturalWidth), 1, 'the picture itself loads');
          assert.equal(await page.getByText('brief.pdf').count(), 1, 'a non-picture file is still a download');
          await page.getByRole('button', { name: 'site-photo.png' }).click();
          await page.getByRole('img', { name: 'Image preview' }).waitFor();
          await page.keyboard.press('Escape');
          await page.getByRole('img', { name: 'Image preview' }).waitFor({ state: 'detached' });
          assert.equal(await page.evaluate(() => window.threadClosed), 0, 'Escape closes the picture, not the thread');
          assert.equal(await picture.isVisible(), true);
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => window.threadClosed === 1);
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
});

test('a picture opened in one thread does not come back after switching away and back', async (t) => {
  const js = await threadScript();
  const browser = await launch();
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await t.test(`${width}x${height}`, async () => {
        const { page, errors } = await mount(browser, js, width, height);
        try {
          const picture = page.getByRole('img', { name: 'site-photo.png' });
          const preview = page.getByRole('img', { name: 'Image preview' });
          await picture.waitFor();
          await page.getByRole('button', { name: 'site-photo.png' }).click();
          await preview.waitFor();
          await page.evaluate(() => window.showThread('t2'));
          await page.getByText('Second thread').first().waitFor();
          assert.equal(await preview.count(), 0, 'the other thread shows no picture from the first');
          await page.evaluate(() => window.showThread('t1'));
          await picture.waitFor();
          await page.waitForTimeout(300);
          assert.equal(await preview.count(), 0, 'back in the first thread, the old preview does not reopen');
          await page.getByRole('button', { name: 'site-photo.png' }).click();
          await preview.waitFor();
          assert.equal(await page.getByRole('button', { name: 'Close image preview' }).count(), 1, 'the close button says what it closes');
          await page.keyboard.press('Escape');
          await preview.waitFor({ state: 'detached' });
          assert.equal(await page.evaluate(() => window.threadClosed), 0, 'Escape closes the picture, not the thread');
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => window.threadClosed === 1);
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
});

test('a picture whose reply is deleted while it is open full size closes; no image keeps a revoked address', async (t) => {
  const js = await threadScript();
  const browser = await launch();
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await t.test(`${width}x${height}`, async () => {
        const { page, errors } = await mount(browser, js, width, height, { signedIn: true });
        try {
          await page.evaluate(() => {
            window.revokedUrls = [];
            const revoke = URL.revokeObjectURL.bind(URL);
            URL.revokeObjectURL = (url) => { window.revokedUrls.push(url); revoke(url); };
          });
          const preview = page.getByRole('img', { name: 'Image preview' });
          await page.getByRole('img', { name: 'site-photo.png' }).waitFor();
          await page.getByRole('button', { name: 'site-photo.png' }).click();
          await preview.waitFor();
          const src = await preview.getAttribute('src');
          await page.evaluate(() => window.__deftDeliver('message:deleted', { id: 'r1', space_id: 's1' }));
          await page.getByRole('img', { name: 'site-photo.png' }).waitFor({ state: 'detached' });
          await page.waitForFunction((url) => window.revokedUrls.includes(url), src);
          await page.waitForTimeout(200);
          assert.deepEqual(await page.evaluate(() => [...document.images].map((img) => img.src)
            .filter((url) => window.revokedUrls.includes(url))), [], 'no image shows a revoked address');
          assert.equal(await preview.count(), 0, 'the preview of a deleted reply closes');
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => window.threadClosed === 1);
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
});

test('the huddle shows no "coming soon" buttons; mute and leave still work', async (t) => {
  const js = await huddleScript();
  const browser = await launch();
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await t.test(`${width}x${height}`, async () => {
        const { page, errors } = await mount(browser, js, width, height);
        try {
          await page.getByRole('button', { name: 'Leave huddle' }).first().waitFor();
          const text = await page.locator('body').evaluate((body) => body.innerHTML.toLowerCase());
          assert.equal(text.includes('coming soon'), false);
          for (const name of ['Share', 'Add']) assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
          assert.equal(await page.locator('button:disabled').count(), 0, 'no dead buttons');
          await page.getByRole('button', { name: 'Mute huddle microphone' }).first().click();
          await page.getByRole('button', { name: 'Leave huddle' }).first().click();
          assert.deepEqual(await page.evaluate(() => [window.toggledMute, window.left]), [1, 1]);
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
});
