import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The production HuddleOverlay, mounted against the test api.
async function bundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'chat-context', setup(b) {
      b.onResolve({ filter: /^@\/lib\/chat-context$/ }, () => ({ path: 'chat-context', namespace: 'stub' }));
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

const huddleScript = () => bundle(`import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {HuddleOverlay} from './src/components/huddle-overlay';
  window.left = 0; window.toggledMute = 0;
  createRoot(document.getElementById('root')).render(
    <HuddleOverlay huddleId="h1" spaceId="s1" muted={false} duration={65} expanded speakingMap={new Map()} connection="connected" selfUserId={null} cameraOn={false} localVideo={null} remoteVideos={new Map()} onToggleCamera={() => {}}
      participants={[{user_id: 'u-priya', user_name: 'Priya Shah', muted: false}]}
      onToggleMute={() => { window.toggledMute += 1; }} onToggleExpanded={() => {}} onLeave={() => { window.left += 1; }} />);`);

async function mount(browser, js, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' }));
  await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
  await page.addScriptTag({ content: js });
  return { page, errors };
}

async function launch() {
  return chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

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
