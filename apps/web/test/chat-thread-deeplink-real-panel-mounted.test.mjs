import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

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
      window.real = {writes:[], navigate:navigateClient, hold:new Set(), holdSecond:new Set(), failSecond:new Set(), seenThreadReads:{}, repliesByThread:{}, held:[]};
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || !bare.startsWith('/api/messages/') || !bare.endsWith('/thread')) return undefined;
        const id = bare.split('/')[3];
        const count = (window.real.seenThreadReads[id] = (window.real.seenThreadReads[id] || 0) + 1);
        const replies = window.real.repliesByThread[id] || [];
        const found = {body:{parent:{...THREAD_ROOT, id, space_id:'s1', content:'Cedar note [' + id + ']'}, replies}};
        if (count === 2 && window.real.failSecond.has(id)) {
          window.real.failSecond.delete(id);
          return {status:500, body:{error:'Temporary thread read error'}};
        }
        // A held thread's read waits until the test lets it go.
        const shouldHold = window.real.hold.has(id) || (count === 2 && window.real.holdSecond.has(id));
        if (!shouldHold) return found;
        if (count === 2) window.real.holdSecond.delete(id);
        return new Promise(resolve => window.real.held.push({id, count, release: () => resolve(found)}));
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
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../app/(app)/chat/page.tsx";
      @source "../components/side-panel-place.tsx";
      @source "../components/thread-panel.tsx";
      @source "../components/jump-to-latest-pill.tsx";
      @source "../components/rich-composer.tsx";`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  return { js: result.outputFiles[0].text, css: css.css };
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
      const { js, css } = await bundlePromise;
      const browser = await chromium.launch({headless:true,
        ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath:process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
      try {
        const page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        // React reports render-phase update problems on the console, not as page errors.
        page.on('console', m => { if (m.type() === 'error' && /Cannot update a component|Maximum update depth|while rendering a different component/.test(m.text())) errors.push(m.text()); });
        await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>'}));
        await page.goto('http://127.0.0.1/chat?space=s1');
        await page.evaluate(() => localStorage.setItem('deft-access-token', 'mounted-test'));
        await page.addStyleTag({content:css});
        await page.addScriptTag({content:js});
        await page.getByTestId('channel').waitFor();
        await run(page);
        assert.deepEqual(errors, [], 'no browser errors');
      } finally { await browser.close(); }
    });
  }
}

function makeReplies(rootId, count = 24, deletedIds = []) {
  const deleted = new Set(deletedIds);
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const id = `reply-${n}`;
    return {
      id,
      parent_id: rootId,
      space_id: 's1',
      content: `<p>Reply ${n} in ${rootId}: line one of launch discussion</p><p>Line two with enough height to scroll cleanly inside the thread list.</p>`,
      user_id: n % 2 === 0 ? 'u-rahul' : 'u-priya',
      user_name: n % 2 === 0 ? 'Rahul Mehta' : 'Priya Shah',
      user_avatar: null,
      is_deleted: deleted.has(id),
      edited_at: null,
      created_at: new Date(Date.UTC(2026, 9, 22, 10, 0, n)).toISOString(),
      reactions: [],
      file_ids: [],
    };
  });
}

async function replyMetrics(page, id) {
  return page.evaluate(targetId => {
    const row = document.querySelector(`[data-thread-reply="${CSS.escape(targetId)}"]`);
    if (!row) return null;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return null;
    const r = row.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    return {
      highlighted: row.getAttribute('data-highlighted'),
      hasHighlightClass: row.classList.contains('message-highlight'),
      inView: r.top >= s.top - 2 && r.bottom <= s.bottom + 2,
      scrollTop: scroller.scrollTop,
      awayFromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
    };
  }, id);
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

mounted('a slow deep link captures its reply target before URL cleanup, centers and tints it once loaded, and never scrolls on later edits', async page => {
  const replies = makeReplies('root-cedar', 24);
  await page.evaluate(list => {
    window.real.repliesByThread['root-cedar'] = list;
    window.real.holdSecond.add('root-cedar');
  }, replies);
  await navigate(page, '/chat?space=s1&message=reply-4&thread=root-cedar');
  await open(page, 'root-cedar');
  // The panel strips message= before its own thread read finishes.
  await at(page, '/chat?space=s1&thread=root-cedar');
  await page.waitForFunction(() => window.real.held.some(r => r.id === 'root-cedar' && r.count === 2));
  await page.evaluate(() => { for (const read of window.real.held) read.release(); });
  await page.locator('[data-thread-reply="reply-4"][data-highlighted="true"]').waitFor();
  // Past the 100 ms ordinary bottom timer: reply-4 stays centered and tinted, not pushed to the bottom.
  await page.waitForTimeout(250);
  const metrics = await replyMetrics(page, 'reply-4');
  assert.ok(metrics, 'reply-4 rendered inside the scrollable thread list');
  assert.equal(metrics.highlighted, 'true');
  assert.equal(metrics.hasHighlightClass, true);
  assert.equal(metrics.inView, true, 'reply-4 is centered in view');
  assert.ok(metrics.awayFromBottom > 100, `opening bottom timer suppressed (away=${metrics.awayFromBottom})`);
  // Room stays still for reply links.
  assert.equal(await page.getByTestId('channel').getAttribute('data-highlight'), null);
  // A later edit of reply-4 never re-scrolls the list.
  const beforeEditTop = metrics.scrollTop;
  await page.evaluate(() => window.__deftDeliver('message:edited', {
    id: 'reply-4', space_id: 's1', content: '<p>Reply 4 edited live</p><p>Line two with enough height to scroll cleanly inside the thread list.</p>',
    edited_at: '2026-10-22T10:15:00.000Z',
  }));
  await page.locator('[data-thread-reply="reply-4"]').getByText('Reply 4 edited live').waitFor();
  await page.waitForTimeout(150);
  const afterEdit = await replyMetrics(page, 'reply-4');
  assert.ok(Math.abs(afterEdit.scrollTop - beforeEditTop) <= 4, `no scroll jump on edit (${beforeEditTop} -> ${afterEdit.scrollTop})`);
  // Tint clears after 3 s.
  await page.waitForFunction(() => !document.querySelector('[data-thread-reply="reply-4"]')?.hasAttribute('data-highlighted'), null, { timeout: 4500 });
});

mounted('a failed read keeps its deep-link target across URL cleanup and centers it after Retry', async page => {
  const replies = makeReplies('root-cedar', 24);
  await page.evaluate(list => {
    window.real.repliesByThread['root-cedar'] = list;
    window.real.failSecond.add('root-cedar');
  }, replies);
  await navigate(page, '/chat?space=s1&message=reply-5&thread=root-cedar');
  await open(page, 'root-cedar');
  await at(page, '/chat?space=s1&thread=root-cedar');
  await page.getByText('Could not load replies.').waitFor();
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.locator('[data-thread-reply="reply-5"][data-highlighted="true"]').waitFor();
  await page.waitForTimeout(200);
  const metrics = await replyMetrics(page, 'reply-5');
  assert.equal(metrics.inView, true);
  assert.ok(metrics.awayFromBottom > 100);
});

mounted('two same-root links retarget cleanly, latest jump reaches new replies, and absent or deleted targets fall back to bottom', async page => {
  const replies = makeReplies('root-cedar', 24, ['reply-2']);
  await page.evaluate(list => { window.real.repliesByThread['root-cedar'] = list; }, replies);
  await navigate(page, '/chat?space=s1&message=reply-4&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-4"][data-highlighted="true"]').waitFor();
  await page.waitForTimeout(200);
  assert.equal((await replyMetrics(page, 'reply-4')).inView, true);

  // Second link on the same root retargets to reply-11 and clears reply-4's tint.
  await navigate(page, '/chat?space=s1&message=reply-11&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-11"][data-highlighted="true"]').waitFor();
  await page.waitForTimeout(200);
  assert.equal((await replyMetrics(page, 'reply-4')).highlighted, null);
  assert.equal((await replyMetrics(page, 'reply-11')).inView, true);

  // A new live reply while away from bottom offers Jump to latest and jumps to the end.
  await page.evaluate(() => window.__deftDeliver('message:new', {
    id: 'reply-25', parent_id: 'root-cedar', space_id: 's1', content: '<p>Brand new reply 25</p>',
    user_id: 'u-rahul', user_name: 'Rahul Mehta', user_avatar: null, is_deleted: false, edited_at: null,
    created_at: '2026-10-22T10:30:00.000Z', reactions: [], file_ids: [],
  }));
  const jump = page.getByRole('button', { name: /Jump to latest|New messages/i });
  await jump.waitFor();
  await jump.click();
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-25"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });

  // Deleted target falls back to ordinary bottom opening.
  await page.keyboard.press('Escape');
  await closed(page);
  await navigate(page, '/chat?space=s1&message=reply-2&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-24"]').waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-24"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });
  assert.equal(await page.locator('[data-highlighted="true"]').count(), 0);

  // Absent target falls back to ordinary bottom opening.
  await page.keyboard.press('Escape');
  await closed(page);
  await navigate(page, '/chat?space=s1&message=reply-absent&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-24"]').waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-24"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });
  assert.equal(await page.locator('[data-highlighted="true"]').count(), 0);
});

mounted('same-root retargets from a centered reply to a deleted or absent reply clear the highlight and fall back to the bottom', async page => {
  const replies = makeReplies('root-cedar', 24, ['reply-2']);
  await page.evaluate(list => { window.real.repliesByThread['root-cedar'] = list; }, replies);

  await navigate(page, '/chat?space=s1&message=reply-4&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-4"][data-highlighted="true"]').waitFor();
  await page.waitForTimeout(200);
  const centeredBeforeDeleted = await replyMetrics(page, 'reply-4');
  assert.equal(centeredBeforeDeleted.inView, true);
  assert.ok(centeredBeforeDeleted.awayFromBottom > 100, `centered away from bottom (${centeredBeforeDeleted.awayFromBottom})`);
  const writesAfterOpen = await page.evaluate(() => window.real.writes.length);

  // Same-root retarget (without closing the panel) to deleted reply-2 clears the highlight and scrolls to bottom.
  await navigate(page, '/chat?space=s1&message=reply-2&thread=root-cedar');
  await page.waitForFunction(() => document.querySelectorAll('[data-highlighted="true"]').length === 0);
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-24"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });
  assert.equal(await page.locator('[data-highlighted="true"]').count(), 0);

  // Re-center reply-4 on the same open panel, then retarget directly to an absent reply.
  await navigate(page, '/chat?space=s1&message=reply-4&thread=root-cedar');
  await page.locator('[data-thread-reply="reply-4"][data-highlighted="true"]').waitFor();
  await page.waitForTimeout(200);
  const centeredBeforeAbsent = await replyMetrics(page, 'reply-4');
  assert.equal(centeredBeforeAbsent.inView, true);
  assert.ok(centeredBeforeAbsent.awayFromBottom > 100, `re-centered away from bottom (${centeredBeforeAbsent.awayFromBottom})`);

  await navigate(page, '/chat?space=s1&message=reply-absent&thread=root-cedar');
  await page.waitForFunction(() => document.querySelectorAll('[data-highlighted="true"]').length === 0);
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-24"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });
  assert.equal(await page.locator('[data-highlighted="true"]').count(), 0);
  assert.equal(await page.evaluate(() => window.real.writes.length), writesAfterOpen, 'panel stayed open across both same-root retargets');
});

mounted('switching thread A to B cancels prior timers and Back returns cleanly', async page => {
  await page.evaluate(([alpha, beta]) => {
    window.real.repliesByThread['root-alpha'] = alpha;
    window.real.repliesByThread['root-beta'] = beta;
  }, [makeReplies('root-alpha', 20), makeReplies('root-beta', 20)]);
  await navigate(page, '/chat?space=s1&message=reply-4&thread=root-alpha');
  await page.locator('[data-thread-reply="reply-4"][data-highlighted="true"]').waitFor();
  await at(page, '/chat?space=s1&thread=root-alpha');
  // Switch to another thread root B with no reply target.
  await navigate(page, '/chat?space=s1&thread=root-beta');
  await page.waitForFunction(() => window.real.writes.at(-1)?.id === 'root-beta');
  await open(page, 'root-beta');
  await page.locator('[data-thread-reply="reply-20"]').waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-thread-reply="reply-20"]');
    if (!row) return false;
    let scroller = row.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= 12;
  });
  assert.equal(await page.locator('[data-highlighted="true"]').count(), 0, 'thread A target never leaks to thread B');
  // Back returns to thread A cleanly.
  await page.evaluate(() => window.history.back());
  await page.waitForFunction(() => window.real.writes.at(-1)?.id === 'root-alpha');
  await open(page, 'root-alpha');
});
