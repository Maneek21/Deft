import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The real chat page with the REAL ThreadPanel. The panel owns the address:
// opening writes `&thread=` (router.replace) and closing removes it. Only the
// channel is a stand-in, with a reply button that opens a thread the way the
// channel does (setThreadMessage, no navigation of its own). Made-up people.
const CHANNEL = `import React from 'react';
  import {useChatContext} from '@/lib/chat-context';
  import {THREAD_ROOT} from './test/mounted/deft-chat-fixtures';
  export const SpaceChat = ({spaceId, highlightMessageId}) => {
    const {setThreadMessage} = useChatContext();
    return <main data-testid="channel" data-space={spaceId} data-highlight={highlightMessageId}>
      channel {spaceId}
      <button onClick={() => setThreadMessage({...THREAD_ROOT, id: 'root-birch', space_id: spaceId, content: 'Birch note'})}>Reply in thread</button>
    </main>;
  };`;

async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useCallback, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import ChatPage from './src/app/(app)/chat/page';
      import {ChatContext} from '@/lib/chat-context';
      import {navigateClient} from './test/mounted/next-navigation';
      import {THREAD_ROOT} from './test/mounted/deft-chat-fixtures';
      const spaces = ['s1', 's2'].map(id => ({id, name:id, type:'channel', description:null, topic:null, is_default:false}));
      window.real = {writes:[], navigate:navigateClient, hold:new Set(), held:[]};
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || !bare.startsWith('/api/messages/') || !bare.endsWith('/thread')) return undefined;
        const id = bare.split('/')[3];
        const found = {body:{parent:{...THREAD_ROOT, id, space_id:'s1', content:'Cedar note'}, replies:[]}};
        // A held thread's read waits until the test lets it go.
        if (!window.real.hold.has(id)) return found;
        return new Promise(resolve => window.real.held.push({id, release: () => resolve(found)}));
      };
      const noop = () => {};
      function Harness() {
        const [activeSpaceId, setActiveSpaceId] = useState('s1');
        const [threadMessage, setThread] = useState(null);
        const syncActiveSpaceIdFromUrl = useCallback(id => setActiveSpaceId(id), []);
        const setThreadMessage = useCallback(parent => {
          window.real.writes.push({id: parent?.id ?? null, search: location.search});
          setThread(parent);
        }, []);
        return <ChatContext.Provider value={{spaces, orgMembers:[], activeSpaceId, syncActiveSpaceIdFromUrl,
          setActiveSpaceId:noop, refreshSpaces:noop, openDmWith:noop, threadMessage, setThreadMessage}}>
          <ChatPage />
        </ChatContext.Provider>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'channel-stand-in', setup(b) {
      b.onResolve({ filter: /^@\/components\/space-chat$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'tsx', resolveDir: web, contents: CHANNEL }));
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

async function flush(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
}

async function at(page, url) {
  await page.waitForFunction(url => location.pathname + location.search === url, url);
  await flush(page);
}

// The address a navigation pushes, read in the page as it is pushed: the panel may tidy a link's
// address on the next frame, sooner than a look from here could see it.
async function navigate(page, url) {
  const pushed = await page.evaluate(url => new Promise(resolve => {
    const push = window.history.pushState;
    window.history.pushState = function (...args) {
      window.history.pushState = push;
      push.apply(this, args);
      resolve(location.pathname + location.search);
    };
    window.real.navigate(url, 'push');
  }), url);
  assert.equal(pushed, url);
  await flush(page);
}

const panel = page => page.getByRole('heading', { name: 'Thread', exact: true });

async function open(page, id) {
  await panel(page).waitFor();
  assert.equal(await page.evaluate(() => window.real.writes.at(-1)?.id), id);
}

async function closed(page) {
  await flush(page);
  assert.equal(await panel(page).count(), 0, 'no thread panel');
}

let bundlePromise;
function mounted(name, run) {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    test(`${name} (${width}x${height})`, async () => {
      bundlePromise ??= bundle();
      const js = await bundlePromise;
      const browser = await chromium.launch({headless:true,
        ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath:process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
      try {
        const page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        // React reports render-phase update problems on the console, not as page errors.
        page.on('console', m => { if (m.type() === 'error' && /Cannot update a component|Maximum update depth|while rendering a different component/.test(m.text())) errors.push(m.text()); });
        await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<!doctype html><div id="root" style="height:100vh"></div>'}));
        await page.goto('http://127.0.0.1/chat?space=s1');
        await page.evaluate(() => localStorage.setItem('deft-access-token', 'mounted-test'));
        await page.addScriptTag({content:js});
        await page.getByTestId('channel').waitFor();
        await run(page);
        assert.deepEqual(errors, [], 'no browser errors');
      } finally { await browser.close(); }
    });
  }
}

// TESTS:
mounted('an alert link opens its thread, and the panel\'s own address rewrite keeps it open', async page => {
  await navigate(page, '/chat?space=s1&message=reply-one&thread=root-cedar');
  await open(page, 'root-cedar');
  const opened = await page.evaluate(() => window.real.writes.length);
  // The panel drops message= from the address; the same thread stays open.
  await at(page, '/chat?space=s1&thread=root-cedar');
  await page.waitForTimeout(200);
  await open(page, 'root-cedar');
  assert.deepEqual(await page.evaluate(n => window.real.writes.slice(n), opened), [], 'no close and no second open after the rewrite');
});

mounted('after closing a thread, an alert for another reply in it opens it again', async page => {
  await navigate(page, '/chat?space=s1&message=reply-one&thread=root-cedar');
  await open(page, 'root-cedar');
  await page.keyboard.press('Escape');
  await at(page, '/chat?space=s1');
  await closed(page);
  await navigate(page, '/chat?space=s1&message=reply-two&thread=root-cedar');
  await open(page, 'root-cedar');
});

mounted('a thread opened from the reply button closes on Back to an address with no thread', async page => {
  await navigate(page, '/chat?space=s1&message=note-one');
  await page.getByRole('button', { name: 'Reply in thread' }).click();
  await open(page, 'root-birch');
  // The panel writes its thread into the address as a step of its own.
  await at(page, '/chat?space=s1&thread=root-birch');
  await page.evaluate(() => window.history.back());
  await at(page, '/chat?space=s1&message=note-one');
  await closed(page);
});

mounted('an open thread hidden behind a newer, still-loading alert never comes back when the address leaves threads', async page => {
  await navigate(page, '/chat?space=s1&message=reply-one&thread=root-cedar');
  await open(page, 'root-cedar');
  await at(page, '/chat?space=s1&thread=root-cedar');
  await page.evaluate(() => window.real.hold.add('root-elm'));
  await navigate(page, '/chat?space=s1&message=reply-elm&thread=root-elm');
  await page.waitForFunction(() => window.real.held.some(r => r.id === 'root-elm'));
  await closed(page);
  await navigate(page, '/chat?space=s1&message=note-two');
  await page.waitForTimeout(300);
  await closed(page);
  assert.equal(await page.evaluate(() => location.pathname + location.search), '/chat?space=s1&message=note-two', 'no thread written back');
  await page.evaluate(() => { for (const read of window.real.held) read.release(); });
  await page.waitForTimeout(300);
  await closed(page);
});

mounted('a thread opened from the reply button, hidden behind a newer still-loading alert, never comes back when the address leaves threads', async page => {
  await page.getByRole('button', { name: 'Reply in thread' }).click();
  await open(page, 'root-birch');
  // The panel writes its thread into the address.
  await at(page, '/chat?space=s1&thread=root-birch');
  await page.evaluate(() => window.real.hold.add('root-elm'));
  await navigate(page, '/chat?space=s1&message=reply-elm&thread=root-elm');
  await page.waitForFunction(() => window.real.held.some(r => r.id === 'root-elm'));
  await closed(page);
  await navigate(page, '/chat?space=s1&message=note-cedar');
  await page.waitForTimeout(300);
  await closed(page);
  assert.equal(await page.evaluate(() => location.pathname + location.search), '/chat?space=s1&message=note-cedar', 'no thread written back');
  await page.evaluate(() => { for (const read of window.real.held) read.release(); });
  await page.waitForTimeout(300);
  await closed(page);
});
