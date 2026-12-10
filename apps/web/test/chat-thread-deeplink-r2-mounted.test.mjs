import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The round-2 reviewer's findings, on the round-2 tester's harness: real page
// effects; the channel, panel and network/navigation boundaries are stand-ins.
// A held read can also fail as a network error, and the page can be unmounted
// and mounted again under a layout that keeps its thread state.
const STUBS = {
  '@/components/space-chat': `export const SpaceChat = ({spaceId, highlightMessageId}) =>
    <main data-testid="channel" data-space={spaceId} data-highlight={highlightMessageId}>channel {spaceId}</main>;`,
  '@/components/public-space-preview': `export const PublicSpacePreview = () => <div data-testid="preview" />;`,
  '@/components/thread-panel': `export const ThreadPanel = ({parentMessage, spaceId, onClose}) => {
    React.useLayoutEffect(() => { window.hostile.commits.push({id:parentMessage.id, search:location.search}); });
    return (<aside data-testid="thread" data-parent={parentMessage.id} data-space={spaceId} data-parent-space={parentMessage.space_id}>
      thread {parentMessage.id}<button onClick={onClose}>Close thread</button>
    </aside>); };`,
};

async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useCallback, useEffect, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import ChatPage from './src/app/(app)/chat/page';
      import {ChatContext} from '@/lib/chat-context';
      import {navigateClient} from './test/mounted/next-navigation';
      const initialSpaces = ['s1', 's2', 's3'].map(id => ({id, name:id, type:'channel', description:null, topic:null, is_default:false}));
      window.hostile = {reads:[], writes:[], commits:[], navigate:navigateClient};
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || !bare.startsWith('/api/messages/') || !bare.endsWith('/thread')) return undefined;
        return new Promise(resolve => {
          const id = bare.split('/')[3];
          window.hostile.reads.push({id, done:false, fail() { this.done = true; resolve('network-error'); },
            release(status = 200, space = 's1') {
            this.done = true;
            resolve({status, body:{parent:{id, space_id:space, content:'Fictional test note',
              user_id:'fictional-mira', user_name:'Mira Example', user_avatar:null,
              is_deleted:false, edited_at:null, created_at:'2026-01-01T00:00:00Z'}}});
          }});
        });
      };
      function Harness() {
        const [activeSpaceId, setActiveSpaceId] = useState(window.hostileInitialActive || 's2');
        const [spaces, setSpaces] = useState(window.hostileEmptySpaces ? [] : initialSpaces);
        const [threadMessage, setThread] = useState(null);
        const [revision, setRevision] = useState(0);
        const [shown, setShown] = useState(true);
        const syncActiveSpaceIdFromUrl = useCallback(id => setActiveSpaceId(id), []);
        const setThreadMessage = useCallback(parent => {
          window.hostile.writes.push({id:parent?.id || null, search:location.search});
          setThread(parent);
        }, []);
        useEffect(() => {
          window.hostile.bump = () => setRevision(v => v + 1);
          window.hostile.refreshSpaces = () => setSpaces(v => v.map(s => ({...s})));
          window.hostile.loadSpaces = () => setSpaces(initialSpaces);
          window.hostile.keepSpaces = ids => setSpaces(initialSpaces.filter(s => ids.includes(s.id)));
          window.hostile.syncActive = setActiveSpaceId;
          window.hostile.setShown = setShown;
          window.hostile.ready = true;
        }, []);
        return <ChatContext.Provider value={{spaces, activeSpaceId, syncActiveSpaceIdFromUrl, threadMessage, setThreadMessage}}>
          <output data-testid="revision">{revision}</output>{shown ? <ChatPage /> : null}
        </ChatContext.Provider>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'stand-ins', setup(b) {
      b.onResolve({ filter: /^@\/components\/(space-chat|public-space-preview|thread-panel)$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ loader: 'tsx', resolveDir: web,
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

let bundlePromise;
const link = (id, space = 's1', message = `reply-${id}`) => `/chat?space=${space}&message=${message}&thread=${id}`;

async function flush(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
}

async function navigate(page, url, mode = 'push') {
  await page.evaluate(({url, mode}) => window.hostile.navigate(url, mode), {url, mode});
  await page.waitForFunction(url => location.pathname + location.search === url, url);
  await flush(page);
}

async function readCount(page, id) {
  return page.evaluate(id => window.hostile.reads.filter(r => r.id === id).length, id);
}

async function release(page, id, {status = 200, space = 's1', all = true} = {}) {
  await page.waitForFunction(id => window.hostile.reads.some(r => r.id === id && !r.done), id);
  await page.evaluate(({id, status, space, all}) => {
    const pending = window.hostile.reads.filter(r => r.id === id && !r.done);
    for (const r of all ? pending : pending.slice(0, 1)) r.release(status, space);
  }, {id, status, space, all});
  await flush(page);
}

async function parentIs(page, id) {
  await page.waitForFunction(id => document.querySelector('[data-testid="thread"]')?.getAttribute('data-parent') === id, id);
}

async function closed(page) {
  await flush(page);
  assert.equal(await page.getByTestId('thread').count(), 0);
}

async function refresh(page) {
  await page.evaluate(() => window.hostile.refreshSpaces());
  await flush(page);
}

function mounted(name, run, {url = '/chat?space=s2', active = 's1', emptySpaces = false} = {}) {
  test(name, async () => {
    bundlePromise ??= bundle();
    const js = await bundlePromise;
    const browser = await chromium.launch({headless:true,
      ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath:process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<!doctype html><div id="root"></div>'}));
      await page.goto(`http://127.0.0.1${url}`);
      await page.evaluate(({active, emptySpaces}) => {
        window.hostileInitialActive = active; window.hostileEmptySpaces = emptySpaces;
      }, {active, emptySpaces});
      await page.addScriptTag({content:js});
      await page.waitForFunction(() => window.hostile?.ready);
      await flush(page);
      await run(page);
      assert.deepEqual(errors, [], 'no unhandled browser errors');
    } finally { await browser.close(); }
  });
}


// The marker permits bundle-only verification without registering browser tests.
async function latestRead(page, id) {
  await page.waitForFunction(id => window.hostile.reads.some(r => r.id === id && !r.done), id);
  return page.evaluate(id => window.hostile.reads.findLastIndex(r => r.id === id && !r.done), id);
}

async function releaseAt(page, index, status = 200, space = 's1') {
  await page.evaluate(({index, status, space}) => {
    const read = window.hostile.reads[index];
    if (!read || read.done) throw Error('No pending read at ' + index);
    read.release(status, space);
  }, {index, status, space});
  await flush(page);
}

async function historyStep(page, direction, expected) {
  await page.evaluate(direction => window.history[direction](), direction);
  await page.waitForFunction(expected => location.pathname + location.search === expected, expected);
  await flush(page);
}

// TESTS:

async function failRead(page, id) {
  await page.waitForFunction(id => window.hostile.reads.some(r => r.id === id && !r.done), id);
  await page.evaluate(id => { for (const r of window.hostile.reads.filter(r => r.id === id && !r.done)) r.fail(); }, id);
  await flush(page);
}

async function openFirst(page) {
  await navigate(page, link('root-aster'));
  await release(page, 'root-aster');
  await parentIs(page, 'root-aster');
}

for (const [label, settle] of [
  ['a 404', page => release(page, 'root-birch', {status:404})],
  ['a 500', page => release(page, 'root-birch', {status:500})],
  ['a network error', page => failRead(page, 'root-birch')],
  ['a parent from another space', page => release(page, 'root-birch', {space:'s3'})],
]) {
  mounted(`r2 review: after ${label} for a newer same-space link, the older thread never shows again`, async page => {
    await openFirst(page);
    await navigate(page, link('root-birch'));
    await settle(page);
    await page.evaluate(() => window.hostile.bump());
    await refresh(page);
    await closed(page);
    assert.deepEqual(await page.evaluate(() => window.hostile.commits.filter(c => c.id === 'root-aster' && c.search.includes('root-birch'))), [],
      'the older thread is never committed under the newer link');
  });
}

mounted('r2 review: after a network error, a new link to the same thread reads it again and opens it', async page => {
  await navigate(page, link('root-aster', 's1', 'reply-one'));
  await failRead(page, 'root-aster');
  await closed(page);
  const before = await readCount(page, 'root-aster');
  await page.evaluate(() => window.hostile.bump());
  await flush(page);
  assert.equal(await readCount(page, 'root-aster'), before, 'unrelated renders do not re-read a failed link');
  await navigate(page, link('root-aster', 's1', 'reply-two'));
  await release(page, 'root-aster');
  await parentIs(page, 'root-aster');
});

mounted('r2 review: coming back to chat by a link without a thread closes a thread the layout still holds', async page => {
  await openFirst(page);
  await page.evaluate(() => window.hostile.setShown(false));
  await navigate(page, '/tasks');
  await navigate(page, '/chat?space=s1&message=m1');
  await page.evaluate(() => window.hostile.setShown(true));
  await flush(page);
  await page.getByTestId('channel').waitFor();
  await closed(page);
});

for (const thread of ['', '%20%20']) {
  mounted(`r2 review: coming back to chat with thread="${thread}" closes a thread the layout still holds`, async page => {
    await openFirst(page);
    await page.evaluate(() => window.hostile.setShown(false));
    await navigate(page, `/chat?space=s1&message=m1&thread=${thread}`);
    await page.evaluate(() => window.hostile.setShown(true));
    await flush(page);
    await page.getByTestId('channel').waitFor();
    await closed(page);
  });
}
