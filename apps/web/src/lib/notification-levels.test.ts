import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from './api';
import { NotificationLevels } from './notification-levels';

const original = { notification_level: 'mentions', is_muted: false };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(t: test.TestContext) {
  const requests: { path: string; signal?: AbortSignal | null; finish: (ok?: boolean) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(init.method, 'PATCH');
    return new Promise<Response>(resolve => {
      requests.push({
        path: new URL(url, 'https://example.test').pathname, signal: init.signal,
        finish: (ok = true) => resolve(new Response('{}', { status: ok ? 200 : 400 })),
      });
    });
  });
  const levels = new NotificationLevels();
  let refreshes = 0;
  const refresh = async () => { refreshes++; throw new Error('offline'); };
  const shown = () => levels.shown('cedar', original);
  const save = (update: Parameters<NotificationLevels['save']>[2]) => levels.save('cedar', original, update, refresh);
  return { levels, requests, shown, save, refreshes: () => refreshes };
}

test('a stale list and failed refresh cannot undo overlapping saves, but a fresh list can', async t => {
  const { levels, requests, shown, save, refreshes } = setup(t);
  const first = save({ level: 'nothing' });
  const last = save({ level: 'all' });
  await flush();
  assert.equal(requests.length, 1);
  requests[0].finish();
  await first;
  await flush();
  const stale = levels.beginRead();
  requests[1].finish();
  await last;
  await flush();
  stale();
  assert.equal(refreshes(), 1);
  assert.equal(shown(), 'all');

  const failed = save({ level: 'nothing' });
  await flush();
  requests[2].finish(false);
  await failed;
  assert.equal(shown(), 'all', 'roll back to the last successful save');
  levels.beginRead()();
  assert.equal(shown(), 'mentions', 'a later successful reload can change the level');
});

test('a remounted picker sees the pending choice and receives the result', async t => {
  const { levels, requests, shown, save } = setup(t);
  const unmount = levels.subscribe(() => {});
  const saving = save({ level: 'nothing' });
  unmount();
  await flush();
  levels.beginRead()();
  const seen = [shown()];
  const unsubscribe = levels.subscribe(() => seen.push(shown()));
  assert.equal(levels.shown('birch', original), 'mentions');
  requests[0].finish(false);
  await saving;
  unsubscribe();
  assert.deepEqual(seen, ['nothing', 'mentions']);
});

test('a stalled picker save aborts after ten seconds and releases the next choice exactly once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { requests, shown, save } = setup(t);
  const first = assert.rejects(save({ level: 'nothing' }), /timed out/);
  const last = save({ level: 'all' });
  await flush();
  t.mock.timers.tick(9_999);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/spaces/cedar/notification-level');
  assert.equal(requests[0].signal?.aborted, false);
  t.mock.timers.tick(1);
  await first;
  await flush();
  assert.equal(requests[0].signal?.aborted, true);
  assert.equal(requests[1].signal?.aborted, false);
  requests[1].finish();
  await last;
  requests[0].finish();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(requests[1].signal?.aborted, false, 'a completed choice clears its timer');
  assert.equal(requests.length, 2);
  assert.equal(shown(), 'all');
});

test('slash mute and unmute stay ordered without a picker timeout and preserve mentions', async t => {
  const { requests, shown, save } = setup(t);
  const mute = save({ muted: true });
  const unmute = save({ muted: false });
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/spaces/cedar/mute');
  assert.equal(requests[0].signal, undefined);
  requests[0].finish();
  await mute;
  await flush();
  assert.equal(shown(), 'nothing');
  requests[1].finish();
  await unmute;
  assert.equal(shown(), 'mentions');
});

test('a choice that still waits when somebody else signs in is not saved for them', async t => {
  const stored = new Map<string, string>();
  const had = ['window', 'localStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { pathname: '/chat', href: '/chat' } } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key),
  } });
  t.after(() => {
    api.useStoredTokens(null, null);
    for (const [name, own] of had) if (own) Object.defineProperty(globalThis, name, own); else Reflect.deleteProperty(globalThis, name);
  });
  const signIn = (id: string, sid: string, turn = 0) => {
    const token = `head.${btoa(JSON.stringify({ id, org_id: 'northwind', sid, turn }))}.sign`;
    api.setTokens(token, token);
  };
  const { requests, shown, save, refreshes } = setup(t);
  signIn('priya', 's1');
  const first = save({ level: 'nothing' });
  const second = save({ level: 'all' });
  await flush();
  // Renewed: still the same person at the same screen.
  signIn('priya', 's1', 1);
  requests[0].finish();
  await first;
  await flush();
  assert.equal(requests.length, 2);

  const waiting = save({ muted: true });
  const outcome = waiting.then(() => 'sent', () => 'not sent');
  signIn('leo', 's2');
  requests[1].finish();
  await second;
  await flush();
  assert.equal(await Promise.race([outcome, flush().then(() => 'still waiting')]), 'not sent');
  assert.deepEqual([requests.length, refreshes()], [2, 0], 'nothing goes out with the next person’s sign-in, nor is the list read');
  assert.equal(shown(), 'all', 'the last one that was saved');

  // Whoever is here now can choose.
  const own = save({ level: 'mentions' });
  await flush();
  requests[2].finish();
  assert.equal((await own).ok, true);
});
