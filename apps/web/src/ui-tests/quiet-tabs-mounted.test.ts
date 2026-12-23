import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml } from '../../test/mounted/app-styles';

// What an open tab asks the server for while nothing happens, in a browser with a clock the test moves: the mention
// chips, the "Mentioned in" panel and the open Inbox. `reads` counts the requests of each kind.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeReferenceChip } from './src/components/native-reference-chip';
import { NativeMentionBacklinks } from './src/components/native-mention-backlinks';
import { useAttention } from './src/hooks/use-attention';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
const params = new URLSearchParams(location.search);
let hidden = params.has('hidden');
Object.defineProperty(document, 'hidden', { get: () => hidden });
Object.defineProperty(document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible' });
// A return to the tab brings both events, unless the test names the ones it wants.
window.__setHidden = (next, events = next ? ['visibilitychange'] : ['visibilitychange', 'focus']) => {
  hidden = next;
  if (events.includes('visibilitychange')) document.dispatchEvent(new Event('visibilitychange'));
  if (events.includes('focus')) window.dispatchEvent(new Event('focus'));
};
// Where in its random wait a reload falls: 0 is at once.
window.__random = 0;
Math.random = () => window.__random;
const CHIPS = [['task', 't1'], ['task', 't2'], ['wiki_page', 'w1'], ['document', 'd1'], ['task', 't1']];
function Chips() {
  const [shown, setShown] = useState([]);
  // Mounted a few seconds apart, as messages arrive.
  useEffect(() => { CHIPS.forEach((_, n) => setTimeout(() => setShown((s) => [...s, n]), n * 3000)); }, []);
  return shown.map((n) => <p key={n} data-chip={CHIPS[n][1]}><NativeReferenceChip kind={CHIPS[n][0]} id={CHIPS[n][1]} /></p>);
}
/** Chips the test adds one at a time. */
function Added() {
  const [ids, setIds] = useState([]);
  useEffect(() => { window.__addChip = (id) => setIds((all) => [...all, id]); }, []);
  return ids.map((id, n) => <p key={n} data-chip={id}><NativeReferenceChip kind="task" id={id} /></p>);
}
function Inbox() {
  const { items, loadMore, acknowledge } = useAttention({ lane: 'needs_you', state: 'open' });
  return <div><button onClick={() => loadMore()}>More</button>
    {items.map((item) => <button key={item.id} onClick={() => acknowledge(item.id)}>{item.title}</button>)}</div>;
}
const show = params.get('show');
const root = createRoot(document.getElementById('root'));
window.__unmount = () => root.unmount();
root.render(show === 'chips' ? <Chips /> : show === 'added' ? <Added /> : show === 'panel'
  ? <NativeMentionBacklinks kind="task" id="t1" /> : <Inbox />);`;

let js = '';
let browser: any;
before(async () => {
  js = (await build({
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    stdin: { resolveDir: web, loader: 'tsx', contents: ENTRY },
    alias: {
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@': path.join(web, 'src'),
    },
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Item = { id: string; title: string };
async function open(t: any, show: 'chips' | 'added' | 'panel' | 'inbox', { hidden = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 400 } });
  t.after(() => context.close());
  await context.clock.install();
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  const server = { lost: new Set<string>(), panel: ['Weekly plan'], items: [{ id: 'a1', title: 'First' }] as Item[], pageSize: 60,
    title: 'Title of', failing: false, holding: false };
  /** While `holding`, a mention answer is made up when it is asked for and sent when the test calls its entry here. */
  const held: Array<() => void> = [];
  const reads = { resolve: 0, panel: 0, inbox: 0 };
  const asked: string[][] = [];
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js });
    if (!url.pathname.startsWith('/api/')) {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: '' }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    }
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const mentions = async (body: unknown) => {
      const failing = server.failing;
      if (server.holding) await new Promise<void>((resolve) => { held.push(resolve); });
      return failing ? json({ error: 'No', code: 'NO' }, 400) : json(body);
    };
    if (url.pathname === '/api/native-mentions/resolve') {
      reads.resolve += 1;
      const refs = route.request().postDataJSON().refs as Array<{ resource_id: string }>;
      asked.push(refs.map((ref) => ref.resource_id));
      return mentions({ items: refs.map((ref) => server.lost.has(ref.resource_id) ? { ref, state: 'unavailable' }
        : { ref, state: 'available', label: `${server.title} ${ref.resource_id}`, href: `/tasks?task=${ref.resource_id}` }) });
    }
    if (url.pathname === '/api/native-mentions/backlinks') {
      reads.panel += 1;
      return mentions({ backlinks: server.panel.map((label) => ({ label, href: '/d/x' })), count: server.panel.length, limited: false });
    }
    if (url.pathname === '/api/attention') {
      reads.inbox += 1;
      const from = Number(url.searchParams.get('cursor') ?? 0);
      const items = server.items.slice(from, from + server.pageSize);
      return json({ items, next_cursor: from + server.pageSize < server.items.length ? String(from + server.pageSize) : null,
        counts: { needs_you: { count: server.items.length, unseen: 0 }, updates: { count: 0, unseen: 0 } } });
    }
    const acted = /^\/api\/attention\/([^/]+)\/acknowledge$/.exec(url.pathname);
    if (acted) server.items = server.items.filter((item) => item.id !== acted[1]);
    return json({});
  });
  await tab.goto(`${ORIGIN}/page?show=${show}${hidden ? '&hidden' : ''}`);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  /** Lets `ms` pass in steps, with a real pause after each for the reads it started. */
  const pass = async (ms: number, step = ms > 60_000 ? 5000 : 1000) => {
    for (let at = 0; at < ms; at += step) {
      await tab.clock.runFor(Math.min(step, ms - at));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await settle();
  };
  const during = async (ms: number) => {
    const from = { ...reads };
    await pass(ms);
    return { resolve: reads.resolve - from.resolve, panel: reads.panel - from.panel, inbox: reads.inbox - from.inbox };
  };
  const hide = (next: boolean, events?: string[]) =>
    tab.evaluate(([to, names]: [boolean, string[] | undefined]) => (window as any).__setHidden(to, names), [next, events]).then(settle);
  const focus = () => tab.evaluate(() => window.dispatchEvent(new Event('focus'))).then(settle);
  const addChip = (id: string) => tab.evaluate((one: string) => (window as any).__addChip(one), id).then(settle);
  /** From here on time moves only when the test moves it. */
  const pause = async () => { await tab.clock.pauseAt(await tab.evaluate(() => Date.now() + 2000)); await settle(); };
  const random = (value: number) => tab.evaluate((next: number) => { (window as any).__random = next; }, value);
  const deliver = (event: string, payload: unknown = {}) =>
    tab.evaluate(([name, value]: [string, unknown]) => (window as any).__deftDeliver(name, value), [event, payload]);
  await settle();
  return { tab, server, held, reads, asked, errors, pass, during, hide, focus, addChip, pause, random, deliver, settle };
}

test('all the chips of a page are asked for together every 30 seconds, and not at all while hidden', async (t) => {
  const { tab, asked, errors, pass, during, hide } = await open(t, 'chips');
  await pass(15_000);
  assert.equal(await tab.getByText('Title of t1').count(), 2);
  assert.equal(asked.flat().filter((id) => id === 't1').length, 1, 'two chips for one task share its answer');
  await pass(30_000);
  const visible = await during(10 * 60_000);
  t.diagnostic(`visible, 10 minutes: ${visible.resolve} requests`);
  assert.equal(visible.resolve, 20);
  assert.deepEqual([...asked.at(-1)!].sort(), ['d1', 't1', 't2', 'w1']);
  await hide(true);
  assert.equal((await during(10 * 60_000)).resolve, 0);
  const before = asked.length;
  await hide(false);
  assert.equal(asked.length - before, 1, 'one refresh on return');
  assert.deepEqual(errors, []);
});

test('a chip whose target is no longer the reader\'s loses its title within 30 seconds, and at once on return', async (t) => {
  const { tab, server, pass, hide, settle } = await open(t, 'chips');
  await pass(15_000);
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  await settle();
  server.lost.add('t1');
  // A second focus just after a refresh does not put the next one off.
  await tab.clock.runFor(500);
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  await pass(29_500, 29_500);
  assert.equal(await tab.getByText('Title of t1').count(), 0);
  assert.equal(await tab.getByText('Unavailable reference').count(), 2);
  await hide(true);
  server.lost.add('t2');
  await pass(60_000);
  await hide(false);
  assert.equal(await tab.getByText('Title of t2').count(), 0);
});

test('the "Mentioned in" panel asks every 60 seconds while visible, on focus and on live events, never while hidden', async (t) => {
  const { tab, server, reads, errors, pass, during, hide, deliver, settle } = await open(t, 'panel');
  await tab.getByText('Weekly plan').waitFor();
  const visible = await during(10 * 60_000);
  t.diagnostic(`visible, 10 minutes: ${visible.panel} requests`);
  assert.equal(visible.panel, 10);

  // A mention added in a task shows at once; a description being typed reloads the list at most every 10 seconds.
  server.panel = ['Weekly plan', 'Release notes'];
  await deliver('task:description_changed', { id: 't9' });
  await tab.getByText('Release notes').waitFor();
  const before = reads.panel;
  for (let n = 0; n < 9; n += 1) { await deliver('task:description_changed', { id: 't9' }); await pass(1000); }
  assert.equal(reads.panel, before);
  await pass(2000);
  assert.equal(reads.panel, before + 1, 'one read after the last event');

  await hide(true);
  await deliver('task:created', { id: 't10' });
  assert.equal((await during(10 * 60_000)).panel, 0);
  const hidden = reads.panel;
  await hide(false);
  assert.equal(reads.panel, hidden + 1, 'one read on return');
  await pass(5000);
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  await settle();
  assert.equal(reads.panel, hidden + 2, 'and one on focus');
  assert.deepEqual(errors, []);
});

test('the "Mentioned in" panel shows a mention in a message at once, and asks nothing for one of another task', async (t) => {
  const { tab, server, reads, errors, pass, deliver } = await open(t, 'panel');
  await tab.getByText('Weekly plan').waitFor();
  await pass(5000);
  const before = reads.panel;
  await deliver('native-mention:changed', { keys: ['task:t2', 'wiki_page:t1'] });
  await deliver('native-mention:changed');
  await pass(5000);
  assert.equal(reads.panel, before);
  server.panel = ['Weekly plan', 'Chat message'];
  for (let n = 0; n < 5; n += 1) await deliver('native-mention:changed', { keys: ['document:d1', 'task:t1'] });
  await pass(2000);
  assert.equal(await tab.getByText('Chat message').count(), 1, 'without waiting for the clock');
  assert.equal(reads.panel, before + 1, 'five together are one read');
  assert.deepEqual(errors, []);
});

test('the open Inbox reloads at once for the first live notice, then every 3 seconds, and once after the last', async (t) => {
  const { tab, server, reads, errors, pass, hide, deliver, settle } = await open(t, 'inbox');
  await tab.getByRole('button', { name: 'First' }).waitFor();
  await pass(5000);
  let before = reads.inbox;
  server.items = [{ id: 'a1', title: 'First' }, { id: 'a2', title: 'Second' }];
  await deliver('attention:new');
  await tab.getByRole('button', { name: 'Second' }).waitFor();
  assert.equal(reads.inbox, before + 1);
  // Twenty more notices in two seconds.
  for (let n = 0; n < 20; n += 1) { await deliver('attention:updated'); await tab.clock.runFor(100); }
  await settle();
  assert.equal(reads.inbox, before + 1);
  server.items = [{ id: 'a3', title: 'Third' }, ...server.items];
  await pass(1500);
  await tab.getByRole('button', { name: 'Third' }).waitFor();
  assert.equal(reads.inbox, before + 2, 'one read after the last notice');
  await pass(6000);
  assert.equal(reads.inbox, before + 2);

  // What the person does themselves shows at once, whatever was just reloaded.
  await deliver('attention:updated');
  await settle();
  before = reads.inbox;
  await tab.getByRole('button', { name: 'Third' }).click();
  await tab.getByRole('button', { name: 'Third' }).waitFor({ state: 'detached' });
  assert.equal(reads.inbox, before + 1);

  await pass(5000);
  await hide(true);
  before = reads.inbox;
  for (let n = 0; n < 5; n += 1) { await deliver('attention:new'); await pass(4000); }
  await pass(2 * 60_000);
  assert.equal(reads.inbox, before, 'nothing while hidden');
  await hide(false);
  assert.equal(reads.inbox, before + 1, 'one read on return');
  assert.deepEqual(errors, []);
});

test('a grouped reload reads every page that is open, as before', async (t) => {
  const { tab, server, pass, hide, deliver } = await open(t, 'inbox');
  await tab.getByRole('button', { name: 'First' }).waitFor();
  server.pageSize = 2;
  server.items = ['One', 'Two', 'Three', 'Four'].map((title, n) => ({ id: `p${n}`, title }));
  await deliver('attention:new');
  await tab.getByRole('button', { name: 'Two' }).waitFor();
  await tab.getByRole('button', { name: 'More' }).click();
  await tab.getByRole('button', { name: 'Four' }).waitFor();
  server.items = server.items.map((item) => (item.title === 'Four' ? { ...item, title: 'Four again' } : item));
  await pass(4000);
  await deliver('attention:updated');
  await tab.getByRole('button', { name: 'Four again' }).waitFor();
  await pass(4000);
  await hide(true);
  server.items = server.items.map((item) => (item.title === 'Four again' ? { ...item, title: 'Four at last' } : item));
  await deliver('attention:updated');
  await pass(4000);
  await hide(false);
  await tab.getByRole('button', { name: 'Four at last' }).waitFor();
});

test('a tab that starts hidden asks for its chips once, together, when it is first shown', async (t) => {
  const { tab, reads, asked, errors, pass, hide } = await open(t, 'chips', { hidden: true });
  await pass(60_000);
  assert.equal(await tab.locator('[data-chip]').count(), 5);
  assert.equal(reads.resolve, 0, 'nothing while hidden');
  await hide(false, ['visibilitychange']);
  assert.deepEqual(asked.map((ids) => [...ids].sort()), [['d1', 't1', 't2', 'w1']]);
  assert.equal(await tab.getByText('Title of').count(), 5);
  assert.deepEqual(errors, []);
});

test('a panel in a tab that starts hidden makes its first read, then none until the tab is shown', async (t) => {
  const { reads, during, hide } = await open(t, 'panel', { hidden: true });
  assert.equal(reads.panel, 1);
  assert.equal((await during(5 * 60_000)).panel, 0);
  await hide(false);
  assert.equal(reads.panel, 2);
});

test('a chip that appears while the tab is hidden asks nothing; the return asks once for all', async (t) => {
  const { tab, asked, pass, hide, addChip } = await open(t, 'added');
  await addChip('t1');
  assert.deepEqual(asked, [['t1']]);
  await pass(5000);
  await hide(true);
  await addChip('t2');
  await addChip('t3');
  await pass(60_000);
  assert.equal(asked.length, 1, 'nothing while hidden');
  await hide(false);
  assert.deepEqual(asked.slice(1).map((ids) => [...ids].sort()), [['t1', 't2', 't3']]);
  for (const id of ['t1', 't2', 't3']) assert.equal(await tab.getByText(`Title of ${id}`).count(), 1);
});

test('a second chip for a target already being asked for waits for that answer', async (t) => {
  const { tab, server, held, asked, addChip, settle } = await open(t, 'added');
  server.holding = true;
  await addChip('t1');
  await addChip('t1');
  assert.deepEqual(asked, [['t1']]);
  assert.equal(await tab.getByText('@…').count(), 2);
  held[0]!();
  await settle();
  assert.equal(await tab.getByText('Title of t1').count(), 2);
  assert.equal(asked.length, 1);
});

test('an older answer that arrives last never replaces a newer one, in a chip or in the panel', async (t) => {
  await t.test('chip', async (t) => {
    const { tab, server, held, pause, focus, addChip, settle } = await open(t, 'added');
    await pause();
    server.holding = true;
    server.title = 'Old title of';
    await addChip('t1');
    server.title = 'New title of';
    await focus();
    assert.equal(held.length, 2);
    held[1]!();
    await tab.getByText('New title of t1').waitFor();
    held[0]!();
    await settle();
    assert.equal(await tab.getByText('New title of t1').count(), 1);
  });
  for (const late of ['answer', 'error']) await t.test(`panel, a late ${late}`, async (t) => {
    const { tab, server, held, pause, pass, focus, settle } = await open(t, 'panel');
    await tab.getByText('Weekly plan').waitFor();
    await pause();
    server.holding = true;
    server.panel = ['Old list'];
    server.failing = late === 'error';
    await focus();
    server.failing = false;
    server.panel = ['New list'];
    await pass(2000);
    await focus();
    assert.equal(held.length, 2);
    held[1]!();
    await tab.getByText('New list').waitFor();
    held[0]!();
    await settle();
    assert.equal(await tab.getByText('New list').count(), 1);
    assert.equal(await tab.getByText('could not be loaded').count(), 0);
  });
});

test('a failed request takes the title or the list away, and the next one brings it back', async (t) => {
  await t.test('chip', async (t) => {
    const { tab, server, errors, pause, pass, addChip } = await open(t, 'added');
    await pause();
    await addChip('t1');
    await tab.getByText('Title of t1').waitFor();
    server.failing = true;
    await pass(30_000);
    assert.equal(await tab.getByText('Unavailable reference').count(), 1);
    server.failing = false;
    await pass(30_000);
    assert.equal(await tab.getByText('Title of t1').count(), 1);
    assert.deepEqual(errors, []);
  });
  await t.test('panel', async (t) => {
    const { tab, server, errors, pause, pass, focus } = await open(t, 'panel');
    await tab.getByText('Weekly plan').waitFor();
    await pause();
    server.failing = true;
    await focus();
    assert.equal(await tab.getByText('References could not be loaded').count(), 1);
    assert.equal(await tab.getByText('Weekly plan').count(), 0);
    server.failing = false;
    await pass(60_000);
    assert.equal(await tab.getByText('Weekly plan').count(), 1);
    assert.deepEqual(errors, []);
  });
});

test('visibilitychange alone and focus alone each make one read on return', async (t) => {
  const { reads, pause, pass, hide, focus } = await open(t, 'panel');
  await pause();
  let before = reads.panel;
  for (const event of ['visibilitychange', 'focus']) {
    await hide(true);
    await pass(5000);
    assert.equal(reads.panel, before, 'nothing while hidden');
    await hide(false, [event]);
    assert.equal(reads.panel, before += 1, `${event} alone`);
    await focus();
    assert.equal(reads.panel, before, 'a focus just after it adds none');
    await pass(5000);
  }
  // Another window was in front, and the tab stayed visible.
  await focus();
  assert.equal(reads.panel, before + 1);
});

test('a focus after the computer slept refreshes, though the page clock stood still', async (t) => {
  const { tab, reads, pause, focus } = await open(t, 'panel');
  await pause();
  await focus();
  const before = reads.panel;
  const clocks = () => tab.evaluate(() => [Date.now(), performance.now()]) as Promise<[number, number]>;
  const slept = await clocks();
  await tab.clock.setSystemTime(slept[0] + 900);
  await focus();
  assert.equal(reads.panel, before, 'less than a second');
  await tab.clock.setSystemTime(slept[0] + 3_600_000);
  const woke = await clocks();
  assert.ok(woke[0] - slept[0] >= 3_600_000 && woke[1] - slept[1] < 1000, `the clocks: ${slept} then ${woke}`);
  await focus();
  assert.equal(reads.panel, before + 1);
});

test('a reload that was waiting when the tab was hidden joins the one on return', async (t) => {
  await t.test('panel', async (t) => {
    const { reads, pause, pass, hide, deliver, settle } = await open(t, 'panel');
    await pause();
    await deliver('task:created');
    await settle();
    await pass(1000);
    await deliver('task:created');
    const before = reads.panel;
    await hide(true);
    await pass(2000);
    await hide(false);
    assert.equal(reads.panel, before + 1);
    await pass(20_000);
    assert.equal(reads.panel, before + 1, 'one, not two');
  });
  await t.test('Inbox', async (t) => {
    const { reads, pause, pass, hide, deliver, settle } = await open(t, 'inbox');
    await pass(5000);
    await pause();
    await deliver('attention:new');
    await settle();
    await deliver('attention:new');
    const before = reads.inbox;
    await hide(true);
    await pass(1000);
    await hide(false, ['visibilitychange']);
    assert.equal(reads.inbox, before + 1);
    await pass(20_000);
    assert.equal(reads.inbox, before + 1, 'one, not two');
  });
});

test('the panel waits a random time up to 1.5 seconds before a reload an event causes, and for nothing else', async (t) => {
  const { tab, reads, pause, pass, random, hide, deliver, settle } = await open(t, 'panel');
  assert.equal(reads.panel, 1, 'the first read is at once');
  await pause();
  await random(0.9);
  const event = async () => { await deliver('task:created'); await settle(); };
  await event();
  await pass(1300, 1300);
  assert.equal(reads.panel, 1);
  await pass(100);
  assert.equal(reads.panel, 2, 'after 1.35 seconds');
  // The next one waits its 10 seconds and then its random time.
  await event();
  await pass(11_200, 11_200);
  assert.equal(reads.panel, 2);
  await pass(200);
  assert.equal(reads.panel, 3);
  await pass(15_000);

  await hide(true);
  await event();
  await hide(false, ['visibilitychange']);
  assert.equal(reads.panel, 4, 'the return is at once');
  await pass(15_000);
  assert.equal(reads.panel, 4);

  await event();
  await tab.evaluate(() => (window as any).__unmount());
  await pass(5000);
  assert.equal(reads.panel, 4, 'none after the panel is gone');
});
