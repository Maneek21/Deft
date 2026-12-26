import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';
import { createLiveUnread, withinUnread } from '../hooks/use-live-unread';
import { onConnectionReturn } from '../lib/connection-return';

// The unread numbers of the real app layout follow messages in rooms that are not open, without a reload.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

let code = '';
before(async () => { code = await frameScript(); });

const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(t: any, { unread = [] as Array<{ space_id: string; unread: number }>, spaces = SPACES as unknown[] } = {}) {
  const window = new Window({ url: `${ORIGIN}/chat?space=space-a`, width: 1280, height: 800, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  const document = window.document;
  document.body.innerHTML = '<div id="root"></div>';
  window.console.timeStamp = () => {};
  window.Element.prototype.getClientRects = function (this: any) { return this.isConnected ? [{}] : []; };
  window.HTMLElement.prototype.getClientRects = window.Element.prototype.getClientRects;
  window.__deftTestUser = { timezone: 'Europe/Paris' };
  window.__deftTestData = { spaces, people: PEOPLE, unread };
  const reads: string[] = [];
  window.__reads = reads;
  window.eval(`window.__deftApiOverride = ((server) => (method, bare) => { window.__reads.push(method + ' ' + bare); return server(method, bare); })(${SERVER})`);
  window.eval(code);
  const until = async (what: string, check: () => unknown) => {
    for (const start = Date.now(); !check();) {
      assert.ok(Date.now() - start < 8000, what);
      await pause(10);
    }
  };
  const row = (name: string) => [...document.querySelectorAll('aside .deft-nav-row')].find((el: any) => [...el.querySelectorAll('span')].some((part: any) => part.textContent === name)) as any;
  const count = (name: string) => row(name)?.querySelector('.deft-count')?.textContent ?? null;
  const signal = (message_id: string, more = {}) => window.__deftDeliver('message:unread', { space_id: 'space-b', message_id, user_id: 'u-1', parent_id: null, has_mention: false, ...more });
  await until('the spaces', () => row('design'));
  await until('the first numbers', () => reads.includes('GET /api/spaces/unread'));
  // Past the moment in which a message may be in the first answer already.
  await pause(600);
  return { window, until, row, count, signal, reads, data: window.__deftTestData, highlighted: (name: string) => row(name).querySelector('.deft-count')?.classList.contains('text-white') };
}

test('a message in a room that is not open counts at once, once, whichever event comes first', async (t) => {
  const app = await open(t, { unread: [{ space_id: 'space-b', unread: 2 }] });
  assert.equal(app.count('design'), '2');
  app.signal('m-1');
  await app.until('design', () => app.count('design') === '3');
  assert.equal(app.count('Chat'), '3');
  app.window.__deftDeliver('message:new', { id: 'm-1', space_id: 'space-b', user_id: 'u-1', parent_id: null });
  app.signal('m-1');
  app.window.__deftDeliver('message:new', { id: 'm-2', space_id: 'space-b', user_id: 'u-1', parent_id: null });
  app.signal('m-2');
  app.signal('dm-1', { space_id: 'dm-u-0' });
  await app.until('the direct message', () => app.count('Person 00') === '1');
  await pause();
  assert.equal(app.count('design'), '4');
  assert.equal(app.count('Chat'), '5');
  assert.equal(app.reads.filter((read) => read === 'GET /api/spaces/unread').length, 1, 'nothing was read again');
});

test('own messages, replies, notes and the room on screen do not count', async (t) => {
  const app = await open(t);
  app.signal('own', { user_id: 'u-priya' });
  app.signal('reply', { parent_id: 'root' });
  app.window.__deftDeliver('message:new', { id: 'note', space_id: 'space-b', user_id: 'u-1', parent_id: null, metadata: { kind: 'system_note' } });
  app.signal('here', { space_id: 'space-a' });
  await pause();
  assert.equal(app.count('design'), null);
  assert.equal(app.count('general'), null);
  assert.equal(app.count('Chat'), null);
});

test('a mention is highlighted, also when the room event came first, and goes when the room was read elsewhere', async (t) => {
  const app = await open(t);
  app.window.__deftDeliver('message:new', { id: 'm-1', space_id: 'space-b', user_id: 'u-1', parent_id: null });
  await app.until('it counts', () => app.count('design') === '1');
  assert.equal(app.highlighted('design'), false);
  app.signal('m-1', { has_mention: true });
  await app.until('it is highlighted', () => app.highlighted('design'));
  assert.equal(app.count('design'), '1');
  app.window.__deftDeliver('presence:init', []);
  await app.until('nothing unread', () => app.count('design') === null);
});

test('after a new connection the numbers are the server\'s', async (t) => {
  const app = await open(t, { unread: [{ space_id: 'space-b', unread: 1 }] });
  app.window.__deftDeliver('disconnect');
  app.data.unread = [{ space_id: 'space-b', unread: 7 }];
  app.window.__deftDeliver('connect');
  app.window.__deftDeliver('presence:init', []);
  await app.until('the missed ones', () => app.count('design') === '7');
});

test('a first direct message appears with its number', async (t) => {
  const app = await open(t, { spaces: (SPACES as Array<{ id: string }>).filter((space) => space.id !== 'dm-u-0') });
  assert.equal(app.row('Person 00'), undefined);
  app.data.spaces = SPACES;
  app.data.unread = [{ space_id: 'dm-u-0', unread: 1 }];
  app.signal('first', { space_id: 'dm-u-0' });
  await app.until('the conversation', () => app.count('Person 00') === '1');
  app.signal('first', { space_id: 'dm-u-0' });
  await pause();
  assert.equal(app.count('Person 00'), '1');
});

test('a message that comes while the numbers are read is settled by reading once more', async (t) => {
  const app = await open(t);
  app.data.unread = [{ space_id: 'space-b', unread: 5 }];
  let answer = () => {};
  app.data.hold = { '/api/spaces/unread': new Promise<void>((resolve) => { answer = resolve; }) };
  app.window.__deftDeliver('presence:init', []);
  await app.until('the read', () => app.reads.filter((read) => read === 'GET /api/spaces/unread').length === 2);
  app.signal('meanwhile');
  answer();
  await app.until('the right number', () => app.count('design') === '5');
});

function tracker(known = ['a'], onScreen = '') {
  const counts = { unread: new Map<string, number>(), mentions: new Map<string, number>() };
  const live = createLiveUnread({
    knows: (id) => known.includes(id),
    shown: (id) => counts.unread.get(id) ?? 0,
    onScreen: (id) => id === onScreen,
    bump: () => {},
    setUnread: (next) => { counts.unread = typeof next === 'function' ? next(counts.unread) : next; },
    setMentions: (next) => { counts.mentions = typeof next === 'function' ? next(counts.mentions) : next; },
  });
  return { live, counts };
}

test('a background read waits for the one under way, and many reasons make one read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { live } = tracker();
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
  const finish: Array<() => void> = [];
  const read = () => new Promise<void>((resolve) => { finish.push(resolve); });
  void live.track(read);
  live.arrived({ id: '1', space_id: 'new' }, false);
  live.arrived({ id: '2', space_id: 'new' }, false);
  t.mock.timers.tick(5_000);
  assert.equal(finish.length, 1, 'not while the first is under way');
  finish[0]!();
  await flush();
  assert.equal(finish.length, 2, 'one more after it');
  finish[1]!();
  await flush();
  t.mock.timers.tick(120_000);
  assert.equal(finish.length, 2);
});

test('a steady stream of messages does not read over and over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { live, counts } = tracker();
  let reads = 0;
  const read = async () => { reads += 1; };
  await live.track(read);
  for (let i = 0; i < 6_000; i += 1) {
    live.arrived({ id: String(i), space_id: 'a', has_mention: false }, false);
    t.mock.timers.tick(100);
    for (let j = 0; j < 5; j += 1) await Promise.resolve();
  }
  assert.equal(counts.unread.get('a'), 6_000);
  assert.ok(reads < 20, `${reads} reads in ten minutes`);
  live.dispose();
});

test('mentions never exceed what is unread', () => {
  const same = new Map([['a', 1]]);
  assert.equal(withinUnread(same, new Map([['a', 3]])), same);
  assert.deepEqual([...withinUnread(new Map([['a', 4], ['b', 1]]), new Map([['a', 2]]))], [['a', 2]]);
});

function fakeSocket() {
  const listeners = new Map<string, Set<(data?: any) => void>>();
  const socket: any = {
    on: (event: string, listener: () => void) => { listeners.set(event, (listeners.get(event) ?? new Set()).add(listener)); return socket; },
    off: (event: string, listener: () => void) => { listeners.get(event)?.delete(listener); return socket; },
  };
  return { socket, tell: (event: string, data?: unknown) => { for (const one of [...(listeners.get(event) ?? [])]) one(data); }, left: () => [...listeners.values()].reduce((sum, one) => sum + one.size, 0) };
}

test('many windows read at different moments after a break and after a new name; the room on screen is read soon', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(Math, 'random', () => 0.5);
  const { live } = tracker(['a', 'b'], 'b');
  let reads = 0;
  await live.track(async () => { reads += 1; });
  const { socket, tell, left } = fakeSocket();
  const stop = live.listen(socket, () => {});
  const after = async (ms: number) => { t.mock.timers.tick(ms); for (let i = 0; i < 10; i += 1) await Promise.resolve(); return reads; };
  tell('presence:init');
  assert.equal(await after(1), 2, 'the first connection of the page reads at once');
  tell('disconnect');
  tell('presence:init');
  assert.equal(await after(1_400), 2);
  assert.equal(await after(200), 3);
  tell('space:updated', { id: 'a' });
  assert.equal(await after(1_600), 3);
  assert.equal(await after(200), 4);
  tell('space:updated', { id: 'a' });
  tell('space:updated', { id: 'b' });
  assert.equal(await after(200), 5, 'the one on screen');
  assert.equal(await after(10_000), 5, 'and both with one read');
  stop();
  assert.equal(left(), 0);
});

test('a page that opened without a connection loads again once it is there, once, and spread', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(Math, 'random', () => 0.5);
  const { socket, tell, left } = fakeSocket();
  let returns = 0;
  const stop = onConnectionReturn(socket, () => { returns += 1; });
  const settle = async (ms: number) => { t.mock.timers.tick(ms); await Promise.resolve(); return returns; };
  tell('presence:init');
  assert.equal(await settle(10_000), 0, 'nothing was missed');
  tell('connect_error', new Error('websocket error'));
  tell('connect_error', new Error('websocket error'));
  tell('presence:init');
  assert.equal(await settle(1_000), 0);
  assert.equal(await settle(2_500), 1);
  // Lost again before its turn came: only the last return counts.
  tell('disconnect');
  tell('presence:init');
  await settle(500);
  tell('disconnect');
  assert.equal(await settle(10_000), 1);
  tell('presence:init');
  assert.equal(await settle(10_000), 2);
  tell('disconnect');
  tell('presence:init');
  await settle(0);
  stop();
  assert.equal(await settle(10_000), 2, 'not for a part that has gone');
  assert.equal(left(), 0);
});
