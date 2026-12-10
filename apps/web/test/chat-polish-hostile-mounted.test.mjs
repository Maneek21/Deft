import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// Exported so a temporary, out-of-repository harness can compile these exact
// bundles without starting the node test runner or launching a browser.
export async function buildHostileAssets(kind) {
  const contents = `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {HuddleOverlay} from './src/components/huddle-overlay';
    window.huddleEvents = [];
    function Harness() {
      const [expanded, setExpanded] = useState(false), [muted, setMuted] = useState(false), [left, setLeft] = useState(false);
      if (left) return <p>Huddle ended</p>;
      return <HuddleOverlay huddleId="hostile-huddle" spaceId="s1" expanded={expanded} muted={muted}
        duration={125} speakingMap={new Map()} connection="connected" selfUserId={null} cameraOn={false} localVideo={null} remoteVideos={new Map()} onToggleCamera={() => {}} participants={[{user_id: 'u-luma', user_name: 'Luma Fable', muted: false}]}
        onToggleExpanded={() => {window.huddleEvents.push('expand'); setExpanded(v => !v);}}
        onToggleMute={() => {window.huddleEvents.push('mute'); setMuted(v => !v);}}
        onLeave={() => {window.huddleEvents.push('leave'); setLeft(true);}} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `;
  const result = await build({
    stdin: {contents, resolveDir: web, loader: 'tsx'}, bundle: true, write: false,
    platform: 'browser', format: 'iife', define: {'process.env.NODE_ENV': '"test"'},
    banner: {js: 'var process = { env: { NODE_ENV: "test" } };'},
    plugins: [{name: 'hostile-chat-context', setup(b) {
      b.onResolve({filter: /^@\/lib\/chat-context$/}, () => ({path: 'context', namespace: 'stub'}));
      b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({loader: 'ts', contents:
        `export const useChatContext = () => ({spaces: [{id:'s1', name:'fern', type:'public'}], orgMembers: [{id:'u-luma', name:'Luma Fable'}]});`}));
    }}],
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  // Real responsive CSS matters: without it both huddle variants are visible,
  // and a desktop button can accidentally satisfy a phone-sheet assertion.
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components/huddle-overlay.tsx";
      @source "../components/rich-composer.tsx";`);
  const css = await postcss([tailwind({base: web})]).process(source, {from: path.join(web, 'src/app/globals.css')});
  return {js: result.outputFiles[0].text, css: css.css};
}

// TESTS: the compile-only harness excludes everything below this marker.
const cachedAssets = new Map();
async function run(t, kind, scenario, check) {
  if (!cachedAssets.has(kind)) cachedAssets.set(kind, buildHostileAssets(kind));
  const assets = await cachedAssets.get(kind);
  const browser = await chromium.launch({headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
  try {
    for (const width of [1280, 390]) await t.test(`${width}px`, async () => {
      const page = await browser.newPage({viewport: {width, height: 844}});
      page.setDefaultTimeout(8000);
      const errors = [], externalRequests = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        if (route.request().url().includes('untrusted.invalid')) externalRequests.push(route.request().url());
        return route.fulfill({contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>'});
      });
      try {
        await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
        await page.evaluate(value => {window.hostileCase = value;}, scenario);
        await page.addStyleTag({content: assets.css});
        await page.addScriptTag({content: assets.js});
        await check(page, width);
        assert.deepEqual(errors, [], 'no uncaught runtime errors');
        assert.deepEqual(externalRequests, [], 'attachment URLs must never bypass the protected file API');
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
}

test('hostile: desktop panel and actual phone sheet retain keyboard mute, unmute, minimise, expand and leave', t =>
  run(t, 'huddle', 'controls', async (page, width) => {
    const press = async (locator, key = 'Enter') => {await locator.focus(); await page.keyboard.press(key);};
    const open = () => page.getByRole('button', {name: width < 768 ? 'Open huddle in fern' : 'Expand huddle', exact: true});
    await open().waitFor();
    for (let round = 0; round < 2; round++) {
      await press(open());
      const panel = width < 768 ? page.getByRole('dialog', {name: 'Huddle in #fern'})
        : page.locator('[data-huddle-view="panel-laptop"]');
      await panel.waitFor();
      assert.equal(await page.getByRole('dialog').count(), width < 768 ? 1 : 0, 'only the correct responsive variant is accessible');
      assert.equal(await panel.locator('button:disabled').count(), 0, 'no dead controls');
      assert.equal(await page.getByRole('button', {name: /coming soon|screen share|invite|^Share$|^Add$/i}).count(), 0);
      const mic = muted => panel.getByRole('button', {name: width < 768 ? (muted ? 'Unmute' : 'Mute') : (muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'), exact: true});
      await press(mic(false), 'Space');
      await mic(true).waitFor();
      await press(mic(true));
      await mic(false).waitFor();
      if (round === 0) {
        await press(panel.getByRole('button', {name: 'Minimize huddle', exact: true}));
        await open().waitFor();
      } else {
        await press(panel.getByRole('button', {name: 'Leave huddle', exact: true}));
        await page.getByText('Huddle ended', {exact: true}).waitFor();
      }
    }
    assert.deepEqual(await page.evaluate(() => window.huddleEvents), ['expand', 'mute', 'mute', 'expand', 'expand', 'mute', 'mute', 'leave']);
  }));
