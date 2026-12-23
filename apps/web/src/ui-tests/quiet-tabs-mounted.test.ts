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
let hidden = false;
Object.defineProperty(document, 'hidden', { get: () => hidden });
Object.defineProperty(document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible' });
window.__setHidden = (next) => {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
  if (!next) window.dispatchEvent(new Event('focus'));
};
const CHIPS = [['task', 't1'], ['task', 't2'], ['wiki_page', 'w1'], ['document', 'd1'], ['task', 't1']];
function Chips() {
  const [shown, setShown] = useState([]);
  // Mounted a few seconds apart, as messages arrive.
  useEffect(() => { CHIPS.forEach((_, n) => setTimeout(() => setShown((s) => [...s, n]), n * 3000)); }, []);
  return shown.map((n) => <p key={n} data-chip={CHIPS[n][1]}><NativeReferenceChip kind={CHIPS[n][0]} id={CHIPS[n][1]} /></p>);
}
function Inbox() {
  const { items, loadMore, acknowledge } = useAttention({ lane: 'needs_you', state: 'open' });
  return <div><button onClick={() => loadMore()}>More</button>
    {items.map((item) => <button key={item.id} onClick={() => acknowledge(item.id)}>{item.title}</button>)}</div>;
}
const show = new URLSearchParams(location.search).get('show');
createRoot(document.getElementById('root')).render(show === 'chips' ? <Chips /> : show === 'panel'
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
async function open(t: any, show: 'chips' | 'panel' | 'inbox') {
  const context = await browser.newContext({ viewport: { width: 900, height: 400 } });
  t.after(() => context.close());
  await context.clock.install();
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  const server = { lost: new Set<string>(), panel: ['Weekly plan'], items: [{ id: 'a1', title: 'First' }] as Item[], pageSize: 60 };
  const reads = { resolve: 0, panel: 0, inbox: 0 };
  const asked: string[][] = [];
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js });
    if (!url.pathname.startsWith('/api/')) {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: '' }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    }
    const json = (body: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/native-mentions/resolve') {
      reads.resolve += 1;
      const refs = route.request().postDataJSON().refs as Array<{ resource_id: string }>;
      asked.push(refs.map((ref) => ref.resource_id));
      return json({ items: refs.map((ref) => server.lost.has(ref.resource_id) ? { ref, state: 'unavailable' }
        : { ref, state: 'available', label: `Title of ${ref.resource_id}`, href: `/tasks?task=${ref.resource_id}` }) });
    }
    if (url.pathname === '/api/native-mentions/backlinks') {
      reads.panel += 1;
      return json({ backlinks: server.panel.map((label) => ({ label, href: '/d/x' })), count: server.panel.length, limited: false });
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
  await tab.goto(`${ORIGIN}/page?show=${show}`);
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
  const hide = (hidden: boolean) => tab.evaluate((next: boolean) => (window as any).__setHidden(next), hidden).then(settle);
  const deliver = (event: string, payload: unknown = {}) =>
    tab.evaluate(([name, value]: [string, unknown]) => (window as any).__deftDeliver(name, value), [event, payload]);
  await settle();
  return { tab, server, reads, asked, errors, pass, during, hide, deliver, settle };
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
