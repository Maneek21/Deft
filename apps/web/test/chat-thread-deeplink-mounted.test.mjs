import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The production chat page, opened by an in-app link to a thread in another
// space than the one last open, with the spaces list already loaded. The
// channel and the thread panel are stand-ins; the page's own effects are real.
const STUBS = {
  '@/components/space-chat': `export const SpaceChat = ({ spaceId }) => <main>channel {spaceId}</main>;`,
  '@/components/public-space-preview': `export const PublicSpacePreview = () => null;`,
  '@/components/thread-panel': `export const ThreadPanel = ({ parentMessage, onClose }) =>
    <aside data-testid="thread">thread {parentMessage.id}<button onClick={onClose}>Close thread</button></aside>;`,
};

async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useCallback, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import ChatPage from './src/app/(app)/chat/page';
      import {ChatContext} from '@/lib/chat-context';
      import {SPACES} from './test/mounted/deft-chat-fixtures';
      window.__deftAccessToken = localStorage.getItem('deft-access-token') ?? undefined;
      window.threadReads = 0;
      // The parent read takes a moment, as it does over a network.
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || bare !== '/api/messages/t1/thread') return undefined;
        window.threadReads += 1;
        return new Promise((resolve) => setTimeout(() => resolve(undefined), window.readTakes ?? 80));
      };
      const spaces = [...SPACES, {id: 's2', name: 'design', type: 'public', description: null, topic: null}];
      function Harness() {
        const [activeSpaceId, setActiveSpaceId] = useState('s2');
        const [threadMessage, setThreadMessage] = useState(null);
        const syncActiveSpaceIdFromUrl = useCallback((id) => setActiveSpaceId(id), []);
        return <ChatContext.Provider value={{spaces, activeSpaceId, syncActiveSpaceIdFromUrl, threadMessage, setThreadMessage}}>
          <ChatPage />
        </ChatContext.Provider>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'stand-ins', setup(b) {
      b.onResolve({ filter: /^@\/components\/(space-chat|public-space-preview|thread-panel)$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ loader: 'tsx', resolveDir: web,
        contents: `import React from 'react';\n${STUBS[args.path]}` }));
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

test('an in-app link to a thread in another space opens the thread, and a closed thread stays closed', async () => {
  const js = await bundle();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html><body><div id="root"></div></body></html>' }));
    // The Inbox's link for a reply: the channel, the reply and its thread.
    await page.goto('http://127.0.0.1/chat?space=s1&message=r1&thread=t1');
    await page.addScriptTag({ content: js });
    await page.getByText('channel s1').waitFor();
    await page.getByTestId('thread').waitFor();
    assert.equal(await page.getByTestId('thread').textContent(), 'thread t1Close thread');

    // Closing the thread while the URL still names it never reopens it.
    const reads = await page.evaluate(() => window.threadReads);
    await page.getByRole('button', { name: 'Close thread' }).click();
    await page.waitForTimeout(500);
    assert.equal(await page.getByTestId('thread').count(), 0);
    assert.equal(await page.evaluate(() => window.threadReads), reads, 'no new read after closing');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('a link that names only a message is not followed once another person signed in, in another tab', async () => {
  const js = await bundle();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const token = (id) => `x.${Buffer.from(JSON.stringify({ id, org_id: 'o', sid: `of-${id}` })).toString('base64')}.x`;
  try {
    for (const other of [null, 'mara']) {
      const context = await browser.newContext(), page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' }));
      await page.goto('http://127.0.0.1/chat?message=t1');
      await page.evaluate((mine) => { localStorage.setItem('deft-access-token', mine); window.readTakes = 500; }, token('jo'));
      await page.addScriptTag({ content: js });
      await page.waitForFunction(() => window.threadReads > 0);
      if (other) {
        const tab = await context.newPage();
        await tab.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
        await tab.goto('http://127.0.0.1/login');
        await tab.evaluate((theirs) => localStorage.setItem('deft-access-token', theirs), token(other));
        await page.waitForTimeout(900);
        assert.equal(await page.evaluate(() => window.location.search), '?message=t1');
      } else await page.waitForFunction(() => new URLSearchParams(window.location.search).get('space') === 's1');
      await context.close();
    }
  } finally { await browser.close(); }
});
