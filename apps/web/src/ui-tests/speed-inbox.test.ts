// The bell, Home and the approvals queue follow the server's events, and ask on the clock only as a fallback:
// every 90 seconds while the connection is up, every 15 seconds while it is down.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const COUNT_KEY = '/api/attention?lane=needs_you&limit=1&count_only=1';
const PENDING_KEY = '/api/agent/actions/pending';
/** What both hooks asked every, before this change. */
const BEFORE_MS = 15_000;

type Options = { refreshInterval: number | ((latest: unknown) => number); revalidateOnFocus?: boolean };
type Listener = (payload?: unknown) => void;

/** One tab: both hooks over one SWR store, one socket and one clock. */
function tab({ connected = false, token = 'token' as string | null, random = (() => 0.5) as () => number } = {}) {
  const store = new Map<string, unknown>();
  const options = new Map<string, Options>();
  const reads: string[] = [];
  const effects: Array<() => void | (() => void)> = [];
  type Timer = { run: () => void; ms: number; due: number };
  let timers: Timer[] = [];
  let now = 0;
  const makeSocket = (isConnected: boolean) => {
    const listeners = new Map<string, Listener[]>();
    return {
      connected: isConnected,
      listeners,
      on(event: string, listener: Listener) { listeners.set(event, [...(listeners.get(event) ?? []), listener]); },
      off(event: string, listener: Listener) {
        const all = listeners.get(event) ?? [];
        const at = all.indexOf(listener);
        if (at >= 0) all.splice(at, 1);
      },
    };
  };
  const socket = makeSocket(connected);
  /** The socket a consumer is given now; `replaceSocket` changes it, as signing in again does. */
  let given = socket;
  const deliverTo = (target: typeof socket, event: string, payload?: unknown) => {
    if (event === 'disconnect') target.connected = false;
    if (event === 'connect') target.connected = true;
    for (const listener of [...(target.listeners.get(event) ?? [])]) listener(payload);
  };
  const modules: Record<string, unknown> = {
    react: { useEffect: (effect: () => void | (() => void)) => { effects.push(effect); } },
    swr: {
      __esModule: true,
      default: (key: string, _fetcher: unknown, given?: Options) => {
        if (given) options.set(key, given);
        return { data: store.get(key), error: undefined, isLoading: false, mutate: async () => { reads.push(key); } };
      },
      mutate: async (key: string, data?: unknown) => {
        if (data === undefined) reads.push(key);
        else store.set(key, data);
      },
    },
    '@/lib/api': { api: {} },
    '@/lib/load-error': { isPausedLoadError: () => false, PausedLoadError: class extends Error {} },
    '@/lib/socket': { getSocket: () => given },
  };
  const load = (file: string): Record<string, any> => {
    const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, any> = {};
    vm.runInNewContext(code, {
      exports,
      require: (id: string) => { assert.ok(id in modules, `the test knows the import ${id} of ${file}`); return modules[id]; },
      localStorage: { getItem: () => token },
      setTimeout: (run: () => void, ms = 0) => { const timer = { run, ms, due: now + ms }; timers.push(timer); return timer; },
      clearTimeout: (timer: Timer) => { timers = timers.filter((one) => one !== timer); },
      Math: { random },
    });
    return exports;
  };
  const count = load('hooks/use-inbox-count.ts');
  const pending = load('hooks/use-pending-approvals.ts');
  const unmounts: Array<() => void> = [];
  const every = (key: string, latest: unknown = []) => {
    const interval = options.get(key)!.refreshInterval;
    return typeof interval === 'function' ? interval(latest) : interval;
  };
  return {
    socket,
    options,
    reads,
    /** Renders one more consumer of the count and runs its effect; answers how to unmount that one. */
    mountCount() {
      count.useInboxCount();
      const cleanup = effects.at(-1)!();
      if (cleanup) unmounts.push(cleanup);
      return () => { unmounts.splice(unmounts.indexOf(cleanup as () => void), 1); (cleanup as () => void)(); };
    },
    replaceSocket(isConnected = false) { given = makeSocket(isConnected); return given; },
    deliverTo,
    unmountAll() { unmounts.splice(0).forEach((cleanup) => cleanup()); },
    /** Renders both hooks again and says how often each asks on the clock now. */
    intervals() {
      count.useInboxCount();
      pending.usePendingApprovals();
      return { count: every(COUNT_KEY), pending: every(PENDING_KEY) };
    },
    refusedPending() { pending.usePendingApprovals(); return every(PENDING_KEY, null); },
    pendingInterval() { pending.usePendingApprovals(); return options.get(PENDING_KEY)!.refreshInterval; },
    deliver(event: string, payload?: unknown) { deliverTo(given, event, payload); },
    canChangeNeedsYou: count.canChangeNeedsYou as (event: string, payload?: unknown) => boolean,
    listening: (event: string, target: typeof socket = given) => target.listeners.get(event)?.length ?? 0,
    /** Lets `ms` pass, or as long as the timers waiting now need: those run by time, whatever order they were set in. */
    tick(ms = Infinity) {
      const end = now + ms;
      for (const timer of [...timers].sort((a, b) => a.due - b.due)) {
        // One that ran before it may have cleared it.
        if (timer.due > end || !timers.includes(timer)) continue;
        timers = timers.filter((one) => one !== timer);
        now = timer.due;
        timer.run();
      }
      if (ms !== Infinity) now = end;
    },
    /** How long each waiting timer was set for. */
    waits: () => timers.map(({ ms }) => ms),
  };
}

const sorted = (values: string[]) => [...values].sort();

test('both ask every 15 seconds until the server has joined this connection, and every 90 after', () => {
  const t = tab();
  t.mountCount();
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  // Connected is not joined: events reach this tab only from presence:init on.
  t.deliver('connect');
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  t.deliver('presence:init');
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
});

test('a lost connection goes back to every 15 seconds, and the next join reads both once', () => {
  const t = tab({ connected: true });
  t.mountCount();
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
  t.deliver('disconnect');
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  assert.deepEqual(t.reads, []);
  t.deliver('connect');
  t.deliver('presence:init');
  t.tick();
  assert.deepEqual(sorted(t.reads), sorted([COUNT_KEY, PENDING_KEY]));
});

test('without a signed-in token nothing listens and both stay at 15 seconds', () => {
  const t = tab({ token: null, connected: true });
  t.mountCount();
  assert.equal(t.listening('presence:init'), 0);
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
});

test('once nothing listens any more, the connection is not assumed to be up', () => {
  const t = tab({ connected: true });
  t.mountCount();
  t.mountCount();
  t.unmountAll();
  for (const event of ['presence:init', 'disconnect', 'attention:new', 'attention:updated', 'notification:new']) {
    assert.equal(t.listening(event), 0, event);
  }
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
});

test('a burst of events heard by several consumers makes one read of the count', () => {
  const t = tab({ connected: true });
  t.mountCount();
  t.mountCount();
  t.mountCount();
  for (const event of ['attention:new', 'attention:updated', 'notification:new', 'notification:new']) t.deliver(event);
  t.tick();
  assert.deepEqual(t.reads, [COUNT_KEY]);
  t.reads.length = 0;
  t.deliver('presence:init');
  t.deliver('presence:init');
  t.tick();
  assert.deepEqual(sorted(t.reads), sorted([COUNT_KEY, PENDING_KEY]));
});

test('a notice sent with no Needs-you event still has the count read, which raises its item', () => {
  const t = tab({ connected: true });
  t.mountCount();
  t.deliver('notification:new');
  t.tick();
  assert.deepEqual(t.reads, [COUNT_KEY]);
});

test('both still read on focus, and a refused queue is still not asked on the clock', () => {
  const t = tab({ connected: true });
  t.mountCount();
  t.intervals();
  assert.equal(t.options.get(COUNT_KEY)!.revalidateOnFocus, true);
  assert.equal(t.options.get(PENDING_KEY)!.revalidateOnFocus, true);
  assert.equal(t.refusedPending(), 0);
  t.deliver('disconnect');
  assert.equal(t.refusedPending(), 0);
});

test('the queue’s interval is the same value on every render, so a busy screen does not keep restarting its timer', () => {
  const t = tab({ connected: true });
  t.mountCount();
  const first = t.pendingInterval();
  assert.equal(t.pendingInterval(), first);
  t.deliver('disconnect');
  const down = t.pendingInterval();
  assert.notEqual(down, first);
  assert.equal(t.pendingInterval(), down);
});

test('idle and connected, each key is asked at least 80% less often than before', () => {
  const t = tab({ connected: true });
  t.mountCount();
  const after = t.intervals();
  const window = 30 * 60_000;
  for (const [key, interval] of Object.entries(after)) {
    const before = window / BEFORE_MS;
    const now = window / interval;
    assert.ok(1 - now / before >= 0.8, `${key}: ${before} reads before, ${now} now`);
  }
});

const EVENTS = ['presence:init', 'disconnect', 'attention:new', 'attention:updated', 'notification:new'];

test('however many consumers are mounted, each event has one listener, kept until the last one unmounts', () => {
  const t = tab({ connected: true });
  const first = t.mountCount();
  const second = t.mountCount();
  const third = t.mountCount();
  for (const event of EVENTS) assert.equal(t.listening(event), 1, event);
  first();
  for (const event of EVENTS) assert.equal(t.listening(event), 1, event);
  t.deliver('attention:new');
  t.deliver('attention:updated');
  t.tick();
  assert.deepEqual(t.reads, [COUNT_KEY], 'the others still hear it, once');
  t.deliver('disconnect');
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  t.deliver('connect');
  t.deliver('presence:init');
  second();
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
  third();
  for (const event of EVENTS) assert.equal(t.listening(event), 0, event);
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  // Mounted again later, and while connected: registered once, and no join signal is waited for.
  t.mountCount();
  for (const event of EVENTS) assert.equal(t.listening(event), 1, event);
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
});

test('a replaced socket no longer says whether events reach this tab', () => {
  const t = tab({ connected: true });
  const unmountOld = t.mountCount();
  const old = t.socket;
  t.replaceSocket();
  t.mountCount();
  for (const event of EVENTS) assert.equal(t.listening(event), 1, event);
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 }, 'the new one has not joined yet');
  t.deliverTo(old, 'presence:init');
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  t.deliver('connect');
  t.deliver('presence:init');
  t.deliverTo(old, 'disconnect');
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
  unmountOld();
  for (const event of EVENTS) assert.equal(t.listening(event, old), 0, event);
  for (const event of EVENTS) assert.equal(t.listening(event), 1, event);
  assert.deepEqual(t.intervals(), { count: 90_000, pending: 90_000 });
});

test('with the new socket’s consumers gone, a replaced socket still says nothing', () => {
  const t = tab({ connected: true });
  t.mountCount();
  const old = t.socket;
  t.replaceSocket(true);
  const unmountNew = t.mountCount();
  unmountNew();
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
  t.deliverTo(old, 'presence:init');
  assert.deepEqual(t.intervals(), { count: 15_000, pending: 15_000 });
});

// ───── Which events can change the Needs-you count ─────

/** What the server sends for a room message: the notice, then its item in Updates (lib/attention.ts). */
const roomNotice = (metadata: Record<string, unknown> = {}) => ({ type: 'message', metadata: { message_id: 'm1', space_id: 'room', is_direct_message: false, ...metadata } });
const EVERY_KIND: Array<[string, string, unknown, boolean]> = [
  ['an ordinary room message', 'notification:new', roomNotice(), false],
  ['its item in Updates', 'attention:new', { lane: 'updates', source_type: 'message' }, false],
  ['a direct message', 'notification:new', roomNotice({ is_direct_message: true }), true],
  ['a message notice that does not say whether it is direct', 'notification:new', { type: 'message', metadata: { message_id: 'm1' } }, true],
  ['a message notice whose answer is not a plain no', 'notification:new', roomNotice({ is_direct_message: 'false' }), true],
  ['a message notice with no metadata', 'notification:new', { type: 'message' }, true],
  ['a message notice with null metadata', 'notification:new', { type: 'message', metadata: null }, true],
  ['a room message that asks for something', 'notification:new', roomNotice({ action_required: true }), true],
  ['a room message that says it asks for nothing', 'notification:new', roomNotice({ action_required: false }), false],
  ['a room message whose asking is not a plain yes or no', 'notification:new', roomNotice({ action_required: 'true' }), true],
  ['a room message whose asking is null', 'notification:new', roomNotice({ action_required: null }), true],
  ['a room message notice that names a mention', 'notification:new', roomNotice({ native_mention_delivery_id: 'd1' }), true],
  ['a mention', 'notification:new', { type: 'mention', metadata: { is_direct_message: false } }, true],
  ['a task given to the reader', 'notification:new', { type: 'task_assigned', metadata: {} }, true],
  ['a huddle', 'notification:new', { type: 'huddle_started', metadata: { space_id: 'room' } }, true],
  ['a kind of notice this tab does not know', 'notification:new', { type: 'something_new', metadata: { is_direct_message: false } }, true],
  ['a notice with nothing in it', 'notification:new', undefined, true],
  ['a new approval', 'attention:new', { lane: 'needs_you', source_type: 'agent_action' }, true],
  ['a new item that names no lane', 'attention:new', { source_type: 'agent_action' }, true],
  ['a new item in a lane this tab does not know', 'attention:new', { lane: 'later' }, true],
  ['a new item with nothing in it', 'attention:new', undefined, true],
  ['a changed item, now in Updates', 'attention:updated', { lane: 'updates' }, true],
  ['a changed item in Needs you', 'attention:updated', { lane: 'needs_you' }, true],
  ['an event this tab does not know', 'attention:moved', { lane: 'updates' }, true],
];

for (const [name, event, payload, reads] of EVERY_KIND) {
  test(`${name}: ${reads ? 'the count is read' : 'the count is not read'}`, () => {
    const t = tab({ connected: true });
    assert.equal(t.canChangeNeedsYou(event, payload), reads);
    if (event === 'attention:moved') return; // Nothing sends it, so nothing listens for it.
    t.mountCount();
    t.deliver(event, payload);
    t.tick();
    assert.deepEqual(t.reads, reads ? [COUNT_KEY] : []);
  });
}

test('one ordinary message to a room makes no read in any open tab, and what needs the reader makes one in each', () => {
  const tabs = Array.from({ length: 25 }, () => { const t = tab({ connected: true }); t.mountCount(); return t; });
  const readsAfter = (...sent: Array<[string, unknown]>) => {
    for (const t of tabs) { t.reads.length = 0; sent.forEach(([event, payload]) => t.deliver(event, payload)); t.tick(); }
    return tabs.reduce((sum, t) => sum + t.reads.length, 0);
  };
  assert.equal(readsAfter(['notification:new', roomNotice()], ['attention:new', { lane: 'updates' }]), 0);
  assert.equal(readsAfter(['notification:new', roomNotice({ is_direct_message: true })], ['attention:new', { lane: 'needs_you' }]), 25);
  assert.equal(readsAfter(['attention:new', { lane: 'needs_you' }], ['notification:new', { type: 'mention', metadata: {} }]), 25);
  assert.equal(readsAfter(['attention:new', { lane: 'needs_you', source_type: 'agent_action' }]), 25);
});

test('a room message between two events that count does not hide them', () => {
  const t = tab({ connected: true });
  t.mountCount();
  t.deliver('notification:new', roomNotice());
  t.tick();
  assert.deepEqual(t.reads, []);
  t.deliver('notification:new', roomNotice({ is_direct_message: true }));
  t.deliver('notification:new', roomNotice());
  t.tick();
  assert.deepEqual(t.reads, [COUNT_KEY]);
});

// ───── After a restart every tab rejoins at about the same time ─────

const rejoin = (t: ReturnType<typeof tab>) => { for (const event of ['disconnect', 'connect', 'presence:init']) t.deliver(event); };

test('the first join reads at once; each later one waits up to three seconds more, by chance', () => {
  let chance = 0;
  const t = tab({ random: () => chance });
  t.mountCount();
  t.deliver('connect');
  chance = 0.999;
  t.deliver('presence:init');
  assert.deepEqual(t.waits(), [400], 'the first load is not held back');
  t.tick();
  assert.deepEqual(sorted(t.reads), sorted([COUNT_KEY, PENDING_KEY]));
  for (const [drawn, wait] of [[0, 400], [0.5, 1900], [0.999, 3397]] as const) {
    chance = drawn;
    rejoin(t);
    assert.deepEqual(t.waits().map(Math.round), [wait]);
    t.tick();
  }
});

test('while a rejoin waits, an event that counts is still read without the wait, and once', () => {
  const t = tab({ connected: true });
  t.mountCount();
  rejoin(t);
  t.deliver('attention:new', { lane: 'needs_you' });
  assert.deepEqual(t.waits(), [1900, 400]);
  t.tick(400);
  assert.deepEqual(t.reads, [COUNT_KEY]);
  t.tick();
  assert.deepEqual(t.reads, [COUNT_KEY, PENDING_KEY], 'the wait then reads the approvals only');
  // The next rejoin reads both again.
  t.reads.length = 0;
  rejoin(t);
  t.tick();
  assert.deepEqual(sorted(t.reads), sorted([COUNT_KEY, PENDING_KEY]));
});

test('an event just before a rejoin’s wait ends makes one read of the count, its own', () => {
  const t = tab({ connected: true });
  t.mountCount();
  rejoin(t);
  t.tick(1800);
  t.deliver('attention:new', { lane: 'needs_you' });
  t.tick();
  assert.deepEqual(t.reads, [PENDING_KEY, COUNT_KEY]);
});

test('mounted again on the same socket after the last one left: the old wait reads nothing', () => {
  const t = tab({ connected: true });
  t.mountCount();
  rejoin(t);
  t.unmountAll();
  t.mountCount();
  t.tick();
  assert.deepEqual(t.reads, []);
});

test('signing out, losing the connection again or leaving the screen while a rejoin waits: nothing is read', () => {
  for (const leave of [
    // Signing out and changing workspace both disconnect the socket (lib/socket.ts, disconnectSocket).
    (t: ReturnType<typeof tab>) => t.deliver('disconnect'),
    (t: ReturnType<typeof tab>) => t.unmountAll(),
  ]) {
    const t = tab({ connected: true });
    t.mountCount();
    rejoin(t);
    leave(t);
    t.tick();
    assert.deepEqual(t.reads, []);
  }
});

test('a new workspace’s first join is read at once, and the old one’s wait reads nothing', () => {
  const t = tab({ connected: true });
  t.mountCount();
  rejoin(t);
  t.replaceSocket();
  t.mountCount();
  t.tick();
  assert.deepEqual(t.reads, []);
  t.deliver('connect');
  t.deliver('presence:init');
  assert.deepEqual(t.waits(), [400]);
  t.tick();
  assert.deepEqual(sorted(t.reads), sorted([COUNT_KEY, PENDING_KEY]));
});
