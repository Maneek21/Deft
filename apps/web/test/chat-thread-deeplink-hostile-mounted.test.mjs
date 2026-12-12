import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// Real page/effects; only the channel, panel and network/navigation boundaries
// are replaced. Each parent read is held until explicitly released by the test.
const STUBS = {
  '@/components/space-chat': `export const SpaceChat = ({spaceId, highlightMessageId}) =>
    <main data-testid="channel" data-space={spaceId} data-highlight={highlightMessageId}>channel {spaceId}</main>;`,
  '@/components/public-space-preview': `export const PublicSpacePreview = () => <div data-testid="preview" />;`,
  '@/components/thread-panel': `export const ThreadPanel = ({parentMessage, spaceId, onClose}) =>
    <aside data-testid="thread" data-parent={parentMessage.id} data-space={spaceId} data-parent-space={parentMessage.space_id}>
      thread {parentMessage.id}<button onClick={onClose}>Close thread</button>
    </aside>;`,
};

async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useCallback, useEffect, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import ChatPage from './src/app/(app)/chat/page';
      import {ChatContext} from '@/lib/chat-context';
      import {navigateClient} from './test/mounted/next-navigation';
      const initialSpaces = ['s1', 's2', 's3'].map(id => ({id, name:id, type:'channel', description:null, topic:null, is_default:false}));
      window.hostile = {reads:[], writes:[], navigate:navigateClient};
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || !bare.startsWith('/api/messages/') || !bare.endsWith('/thread')) return undefined;
        return new Promise(resolve => {
          const id = bare.split('/')[3];
          window.hostile.reads.push({id, done:false, release(status = 200, space = 's1') {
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
        const syncActiveSpaceIdFromUrl = useCallback(id => setActiveSpaceId(id), []);
        const setThreadMessage = useCallback(parent => {
          window.hostile.writes.push({id:parent?.id || null, search:location.search});
          setThread(parent);
        }, []);
        useEffect(() => {
          window.hostile.bump = () => setRevision(v => v + 1);
          window.hostile.refreshSpaces = () => setSpaces(v => v.map(s => ({...s})));
          window.hostile.loadSpaces = () => setSpaces(initialSpaces);
          window.hostile.ready = true;
        }, []);
        return <ChatContext.Provider value={{spaces, activeSpaceId, syncActiveSpaceIdFromUrl, threadMessage, setThreadMessage}}>
          <output data-testid="revision">{revision}</output><ChatPage />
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

function mounted(name, run, {url = '/chat?space=s2', active = 's2', emptySpaces = false} = {}) {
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

mounted('hostile: real in-app cross-space navigation survives active-space synchronization', async page => {
  assert.equal(await readCount(page, 't1'), 0);
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  assert.equal(await page.getByTestId('channel').getAttribute('data-space'), 's1');
  assert.equal(await page.getByTestId('channel').getAttribute('data-highlight'), 'reply-t1');
});

mounted('hostile: cold link survives delayed spaces arriving', async page => {
  assert.equal(await readCount(page, 't1'), 0);
  await page.evaluate(() => window.hostile.loadSpaces());
  await flush(page);
  await release(page, 't1');
  await parentIs(page, 't1');
}, {url:link('t1'), emptySpaces:true});

mounted('hostile: cold link with loaded spaces opens', async page => {
  await release(page, 't1');
  await parentIs(page, 't1');
}, {url:link('t1')});

mounted('hostile: current-space link opens without extra parent reads', async page => {
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  assert.equal(await readCount(page, 't1'), 1);
}, {url:'/chat?space=s1', active:'s1'});

mounted('hostile: repeated context renders during a held read still open only once', async page => {
  await navigate(page, link('t1'));
  for (let n = 0; n < 4; n++) {
    await page.evaluate(() => window.hostile.bump());
    await refresh(page);
  }
  await release(page, 't1');
  await parentIs(page, 't1');
  assert.deepEqual(await page.evaluate(() => window.hostile.writes.filter(w => w.id).map(w => w.id)), ['t1']);
});

mounted('hostile: close remains closed through unrelated renders and spaces refresh', async page => {
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  const before = await readCount(page, 't1');
  await page.getByRole('button', {name:'Close thread'}).click();
  await refresh(page);
  await page.evaluate(() => window.hostile.bump());
  await closed(page);
  assert.equal(await readCount(page, 't1'), before, 'closed URL thread must not be read again');
});

mounted('hostile: same-thread navigation preserves close until thread identity leaves URL', async page => {
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  await page.getByRole('button', {name:'Close thread'}).click();
  const before = await readCount(page, 't1');
  // The page keys resolution by thread ID, not history entry or reply ID.
  await navigate(page, link('t1'));
  await navigate(page, link('t1', 's1', 'another-reply'));
  await refresh(page);
  await closed(page);
  assert.equal(await readCount(page, 't1'), before);
  await navigate(page, '/chat?space=s1&message=channel-note');
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  assert.ok(await readCount(page, 't1') > before, 'leaving and re-entering thread is a new link');
});

for (const suffix of ['', '&thread=', '&thread=%20%20']) {
  mounted(`hostile: threadless destination ${JSON.stringify(suffix)} closes without a parent read`, async page => {
    await navigate(page, link('t1'));
    await release(page, 't1');
    await parentIs(page, 't1');
    const before = await readCount(page, 't1');
    await navigate(page, `/chat?space=s1&message=channel-note${suffix}`);
    await refresh(page);
    await closed(page);
    assert.equal(await readCount(page, 't1'), before);
    assert.equal(await page.getByTestId('channel').getAttribute('data-highlight'), 'channel-note');
  });
}

mounted('hostile: late successful old parent never overwrites newer thread', async page => {
  await navigate(page, link('t1'));
  await navigate(page, link('t2', 's3'));
  await release(page, 't2', {space:'s3'});
  await parentIs(page, 't2');
  await release(page, 't1');
  await parentIs(page, 't2');
  assert.ok(await page.evaluate(() => window.hostile.writes.filter(w => w.id).every(w => w.id === 't2')));
});

mounted('hostile: slow parent after channel navigation cannot resurrect a panel', async page => {
  await navigate(page, link('t1'));
  await navigate(page, '/chat?space=s2&message=channel-note');
  await release(page, 't1');
  await refresh(page);
  await closed(page);
  assert.deepEqual(await page.evaluate(() => window.hostile.writes.filter(w => w.id)), []);
});

mounted('hostile: already-open old thread is hidden while a newer cross-space link loads', async page => {
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  await navigate(page, link('t2', 's3'));
  await closed(page);
  await release(page, 't2', {space:'s3'});
  await parentIs(page, 't2');
});

mounted('hostile: push replace back and forward resolve the URL thread', async page => {
  await navigate(page, link('t1'));
  await release(page, 't1');
  await parentIs(page, 't1');
  await navigate(page, link('t2', 's3'), 'replace');
  await release(page, 't2', {space:'s3'});
  await parentIs(page, 't2');
  await page.evaluate(() => window.history.back());
  await page.waitForFunction(() => location.search === '?space=s2');
  await closed(page);
  await page.evaluate(() => window.history.forward());
  await page.waitForFunction(() => new URLSearchParams(location.search).get('thread') === 't2');
  await flush(page);
  await release(page, 't2', {space:'s3'});
  await parentIs(page, 't2');
});

for (const status of [404, 500]) {
  mounted(`hostile: failed parent ${status} does not block a later thread link`, async page => {
    await navigate(page, link('t1'));
    await release(page, 't1', {status});
    await closed(page);
    await navigate(page, link('t2'));
    await release(page, 't2');
    await parentIs(page, 't2');
  });

  mounted(`hostile: canceled ${status} cannot erase the closed newer thread marker`, async page => {
    await navigate(page, link('t1'));
    await navigate(page, link('t2'));
    await release(page, 't2');
    await parentIs(page, 't2');
    await page.getByRole('button', {name:'Close thread'}).click();
    await closed(page);
    const before = await readCount(page, 't2');
    await release(page, 't1', {status});
    await refresh(page);
    assert.equal(await readCount(page, 't2'), before, 'obsolete failure must not cause a read of a closed newer thread');
    await closed(page);
  });
}

mounted('hostile: parent from a different space is never mounted under the URL space', async page => {
  await navigate(page, link('t1', 's1'));
  await release(page, 't1', {space:'s3'});
  await flush(page);
  // Either reject the mismatched parent or canonicalize to its actual space.
  // Never wire the reply composer to a channel different from its parent.
  const panel = page.getByTestId('thread');
  if (await panel.count()) {
    assert.equal(await panel.getAttribute('data-space'), await panel.getAttribute('data-parent-space'));
  }
});
