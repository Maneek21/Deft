import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The production SpaceChat header with each space's member read held until the
// test releases it. Every value the member pill shows is recorded, so a count
// that is not the space's own (a 0, or the last space's count) is caught even
// if it is shown for a single frame.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

export async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useState, useEffect} from 'react';
      import {createRoot} from 'react-dom/client';
      import {SpaceChat} from './src/components/space-chat';
      import {ChatContext} from '@/lib/chat-context';
      const spaces = [
        {id: 's1', name: 'harbor', type: 'public', description: null, topic: null},
        {id: 's2', name: 'orchard', type: 'public', description: null, topic: null},
      ];
      const people = (n) => Array.from({length: n}, (_, i) => ({id: 'p' + i, name: 'Person ' + i, kind: 'human'}));
      window.memberReads = [];
      window.__deftApiOverride = (method, bare) => {
        // The shared test api serves only s1's messages and pins; s2 gets empty lists.
        if (method === 'GET' && bare === '/api/messages/s2') return {body: {messages: []}};
        if (method === 'GET' && bare === '/api/spaces/s2/pins') return {body: []};
        const match = method === 'GET' && bare.match(/^\\/api\\/spaces\\/(s\\d)\\/members$/);
        if (!match) return undefined;
        return new Promise((resolve) => window.memberReads.push({space: match[1],
          release: (n) => resolve({body: people(n)})}));
      };
      function Harness() {
        const [spaceId, setSpaceId] = useState('s1');
        useEffect(() => { window.showSpace = setSpaceId; }, []);
        const space = spaces.find((s) => s.id === spaceId);
        const value = {spaces, activeSpaceId: spaceId, setActiveSpaceId: setSpaceId, syncActiveSpaceIdFromUrl: setSpaceId,
          presence: new Map(), threadMessage: null, setThreadMessage: () => {}, unreadCounts: new Map(), mentionCounts: new Map(),
          markSpaceRead: () => {}, refreshSpaces: () => {}, orgMembers: [], openDmWith: async () => false,
          startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false,
          huddleError: null, clearHuddleError: () => {}, activeHuddles: new Map()};
        return <ChatContext.Provider value={value}>
          <SpaceChat spaceId={spaceId} spaceName={space.name} spaceType={space.type} />
        </ChatContext.Provider>;
      }
      localStorage.setItem('deft-access-token', 'mounted-test-token');
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent',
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
  return result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? result.outputFiles[0].text;
}

// TESTS: the compile-only harness excludes everything below this marker.
test('the member pill shows no number until its own space\'s read returns: never 0, never the last space\'s count', async () => {
  const js = await bundle();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.request().url().startsWith('http://127.0.0.1/')
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' })
      : route.abort());
    await page.goto('http://127.0.0.1/chat?space=s1');
    // Record every text the pill ever shows, from its first appearance.
    await page.evaluate(() => {
      window.pillTexts = [];
      const record = () => {
        const pill = document.querySelector('button[title="View members"]');
        if (!pill) return;
        const text = pill.textContent.trim();
        if (window.pillTexts.at(-1) !== text) window.pillTexts.push(text);
      };
      new MutationObserver(record).observe(document, { subtree: true, childList: true, characterData: true });
    });
    await page.addScriptTag({ content: js });
    const pill = page.locator('button[title="View members"]');
    await pill.waitFor();
    await page.waitForFunction(() => window.memberReads.some((read) => read.space === 's1'));
    await page.waitForTimeout(200);
    assert.equal((await pill.textContent()).trim(), '', 'no number while the read is held');
    await page.evaluate(() => window.memberReads.find((read) => read.space === 's1').release(3));
    await page.waitForFunction(() => document.querySelector('button[title="View members"]').textContent.trim() === '3');

    await page.evaluate(() => window.showSpace('s2'));
    await page.waitForFunction(() => window.memberReads.some((read) => read.space === 's2'));
    await page.waitForTimeout(200);
    assert.equal((await pill.textContent()).trim(), '', 'the new space shows no number while its read is held');
    await page.evaluate(() => window.memberReads.find((read) => read.space === 's2').release(2));
    await page.waitForFunction(() => document.querySelector('button[title="View members"]').textContent.trim() === '2');

    assert.deepEqual(await page.evaluate(() => window.pillTexts), ['', '3', '', '2'],
      'the pill shows only blank or the open space\'s own count');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('on a phone, the channel menu says "Members" until its own space\'s read returns, then "Members (N)"', async () => {
  const js = await bundle();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.request().url().startsWith('http://127.0.0.1/')
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' })
      : route.abort());
    await page.goto('http://127.0.0.1/chat?space=s1');
    await page.addScriptTag({ content: js });
    await page.waitForFunction(() => window.memberReads.some((read) => read.space === 's1'));
    const menuItem = () => page.getByRole('menu', { name: 'Channel actions' }).getByRole('menuitem', { name: /^Members/ });

    await page.getByRole('button', { name: 'More channel actions' }).click();
    assert.equal((await menuItem().textContent()).trim(), 'Members', 'no count while the read is held');
    await page.evaluate(() => window.memberReads.find((read) => read.space === 's1').release(4));
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[role="menuitem"]'))
      .some((item) => item.textContent.trim() === 'Members (4)'));
    await page.keyboard.press('Escape');

    // A new space: the menu goes back to "Members" until that space's own read returns.
    await page.evaluate(() => window.showSpace('s2'));
    await page.waitForFunction(() => window.memberReads.some((read) => read.space === 's2'));
    await page.getByRole('button', { name: 'More channel actions' }).click();
    assert.equal((await menuItem().textContent()).trim(), 'Members', 'the new space shows no count while its read is held');
    await page.evaluate(() => window.memberReads.find((read) => read.space === 's2').release(0));
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[role="menuitem"]'))
      .some((item) => item.textContent.trim() === 'Members (0)'));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
