/**
 * One call rings once in a browser: the open page and the server's alert give it the same mark, whichever comes first,
 * in however many tabs; with no page open the server's alert rings. The browser is a stand-in, deft-sw.js the real one.
 *
 * Run: pnpm --filter @deft/web exec tsx --test src/ui-tests/call-ring.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import vm from 'node:vm';
import { answerCallWorker, ringForCall } from '@/lib/call-ring';
import { clearSessionLocalData, sessionHeldBy } from '@/lib/session-local-data';

type Shown = { title: string; options: { tag: string; silent?: boolean; body?: string; data?: { url: string } } };
/** What the person hears: a page's chime, or a browser alert that is new and not silent. */
let sounds: string[] = [];
let alerts = new Map<string, Shown>();
let focused = false, permission = 'granted', audio = true, worker = true;
let listeners: Record<string, (event: any) => void> = {};
let store = new Map<string, string>();
/** What the page hears from the worker; none while it is null. */
let page: ((event: any) => void) | null = null;
/** Another window of Deft, which has not rung. */
const saysNo = ({ ports }: any) => ports[0].postMessage(false);
let other: (event: any) => void = saysNo;
/** Whether any window of Deft is open. */
let open = true;
/** The worker's clock. */
let clock: (run: () => void, ms: number) => any = setTimeout;
let clockStopped: (timer: any) => void = clearTimeout;
let asked = 0;
/** What the worker does after a page told it that its session has ended. */
let forgetting: Promise<unknown> | undefined;
let stop = () => {};
const saved = new Map<string, PropertyDescriptor | undefined>();
const put = (name: string, value: unknown) => {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
};
const show = (space: string, title: string, options: Shown['options']) => {
  const key = `${space}:${options.tag}`;
  if (!alerts.has(key) && !options.silent) sounds.push(space);
  alerts.set(key, { title, options });
};
// Alerts of pages and of the worker are kept apart, as Chrome does: one tag joins only alerts of the same kind.
const registration = {
  active: { postMessage: (data: unknown) => listeners.message?.({ data, waitUntil: (work: Promise<unknown>) => { forgetting = work; } }) },
  showNotification: async (title: string, options: Shown['options']) => show('worker', title, options),
  getNotifications: async ({ tag }: { tag?: string } = {}) => [...alerts].filter(([key]) => key.startsWith('worker:') && (!tag || key === `worker:${tag}`))
    .map(([key, shown]) => ({ ...shown, tag: shown.options.tag, close: () => { alerts.delete(key); } })),
};
async function push(payload: unknown) {
  let done: unknown;
  listeners.push!({ data: { json: () => payload }, waitUntil: (work: unknown) => { done = work; } });
  await done;
}
/** The worker as the browser starts it, knowing nothing. */
function startWorker() {
  listeners = {};
  vm.runInNewContext(readFileSync(new URL('../../public/deft-sw.js', import.meta.url), 'utf8'), {
    self: {
      addEventListener: (name: string, listener: (event: any) => void) => { listeners[name] = listener; }, registration, location: { origin: 'https://deft.test' },
      clients: { matchAll: async () => (!open ? [] : [{ focused: false, postMessage: (data: unknown, ports: unknown[]) => other({ data, ports }) },
        { focused, postMessage: (data: unknown, ports: unknown[]) => { asked += 1; page?.({ data, ports }); } }]) },
    }, URL, Set, MessageChannel, setTimeout: (run: () => void, ms: number) => clock(run, ms), clearTimeout: (timer: unknown) => clockStopped(timer),
  });
}
const server = { title: 'Kai Moreno started a huddle', body: 'Open Deft to review.', url: '/chat?space=s1', tag: 'huddle-h1' };
const ring = { huddle_id: 'h1', space_id: 's1', created_by_name: 'Kai Moreno' };

beforeEach(() => {
  sounds = []; alerts = new Map(); focused = false; permission = 'granted'; audio = true; worker = true; listeners = {};
  startWorker(); page = null; asked = 0; open = true; other = saysNo; clock = setTimeout; clockStopped = clearTimeout;
  store = new Map<string, string>();
  put('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } });
  let turn = Promise.resolve();
  put('navigator', {
    serviceWorker: {
      getRegistration: async () => (worker ? registration : undefined),
      addEventListener: (_name: string, listener: (event: any) => void) => { page = listener; }, removeEventListener: () => { page = null; },
    },
    locks: { request: (_name: string, run: () => Promise<void>) => { const mine = turn.then(run); turn = mine.catch(() => {}); return mine; } },
  });
  put('document', { hasFocus: () => focused, documentElement: { style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, removeAttribute() {} } });
  put('Notification', class { static get permission() { return permission; } onclick = null; close() {} constructor(title: string, options: Shown['options']) { show('page', title, options); } });
  const tone = () => ({ frequency: {}, connect() {}, start() { sounds.push('chime'); }, stop() {} });
  put('AudioContext', class {
    state = audio ? 'running' : 'suspended'; currentTime = 0; destination = {};
    createGain = () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} });
    createOscillator = tone;
    resume = () => new Promise(() => {});
    close = async () => {};
  });
  // Each test begins with nobody signed in, and nothing that rang.
  clearSessionLocalData();
  stop = answerCallWorker();
});
afterEach(() => { stop(); for (const [name, was] of saved) { if (was) Object.defineProperty(globalThis, name, was); else delete (globalThis as any)[name]; } saved.clear(); });
/** The chime is two tones. */
const heard = () => sounds.join(' ').replaceAll('chime chime', 'chime').split(' ').filter(Boolean);

test('the page in the background, then the server: one sound, one alert', async () => {
  await ringForCall(ring, '#yard');
  assert.deepEqual([heard(), alerts.size], [['chime'], 1]);
  assert.equal([...alerts.values()][0]!.title, 'Huddle in #yard');
  await push(server);
  assert.deepEqual([heard(), [...alerts.keys()]], [['chime'], ['worker:huddle-h1']]);
});

test('the page in front, then the server: the alert comes without a sound', async () => {
  focused = true;
  await ringForCall(ring, '#yard');
  assert.equal(alerts.size, 0);
  await push(server);
  assert.deepEqual([heard(), alerts.size], [['chime'], 1]);
});

test('the server first: the page does not ring again', async () => {
  await push(server);
  await ringForCall(ring, '#yard');
  assert.deepEqual([heard(), alerts.size], [['worker'], 1]);
});

test('in the phone app the phone rings by itself where its alerts are on, and else the page', async () => {
  focused = true;
  worker = false;
  await ringForCall(ring, '#yard', async () => true);
  assert.deepEqual([heard(), alerts.size], [[], 0]);
  await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard', async () => false);
  assert.deepEqual([heard(), alerts.size], [['chime'], 0]);
  await ringForCall({ ...ring, huddle_id: 'h3' }, '#yard', async () => { throw new Error('the app does not say'); });
  assert.deepEqual([heard(), alerts.size], [['chime', 'chime'], 0]);
});

test('three tabs ring once, and the next call rings again', async () => {
  await Promise.all([1, 2, 3].map(() => ringForCall(ring, '#yard')));
  assert.deepEqual([heard(), alerts.size], [['chime'], 1]);
  await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard');
  await push({ ...server, tag: 'huddle-h2' });
  assert.deepEqual([heard(), alerts.size], [['chime', 'chime'], 2]);
});

test('the worker stops its clock once a page has said yes, or all have said no', async () => {
  for (const rung of [true, false]) {
    startWorker();
    if (rung) await ringForCall(ring, '#yard');
    startWorker();
    const running = new Set<number>();
    clock = (_run, ms) => { assert.equal(ms, 500); running.add(1); return 1; };
    clockStopped = (timer) => { running.delete(timer); };
    await push(server);
    assert.deepEqual([asked > 0, running.size], [true, 0], `rung: ${rung}`);
  }
});

test('no page open: the server rings; also for another alert than a call', async () => {
  open = false;
  clock = () => 0;
  await push(server);
  await push({ title: 'Kai Moreno', tag: 'deft-attention-1' });
  assert.deepEqual(heard(), ['worker', 'worker']);
});

test('a page that may not play sound leaves the ringing to an alert', async () => {
  audio = false;
  await ringForCall(ring, null);
  await push(server);
  assert.deepEqual([heard(), alerts.size], [['worker'], 1]);
  // In front it shows no alert itself: the server's one rings.
  focused = true;
  await ringForCall({ ...ring, huddle_id: 'h2' }, null);
  await push({ ...server, tag: 'huddle-h2' });
  assert.deepEqual(heard(), ['worker', 'worker']);
});

test('a browser that never had alerts switched on still rings', async () => {
  worker = false;
  await ringForCall(ring, '#yard');
  assert.deepEqual([heard(), [...alerts.keys()]], [['chime'], ['page:huddle-h1']]);
  permission = 'denied';
  put('navigator', {});
  await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard');
  assert.deepEqual([heard(), alerts.size], [['chime', 'chime'], 1]);
});

test('two calls at a time: each tab, however late, rings for neither again; the last twenty are known', async () => {
  sessionHeldBy('u-ana');
  const other = { ...ring, huddle_id: 'h2' };
  await ringForCall(ring, '#yard');
  await ringForCall(other, '#yard');
  alerts.clear();
  await ringForCall(ring, '#yard');
  await ringForCall(other, '#yard');
  assert.deepEqual(heard(), ['chime', 'chime']);
  focused = true;
  for (let n = 3; n <= 30; n += 1) await ringForCall({ ...ring, huddle_id: `h${n}` }, '#yard');
  assert.equal([...store.values()].join().match(/h\d+/g)!.length, 20);
  sounds = [];
  await ringForCall({ ...ring, huddle_id: 'h11' }, '#yard');
  assert.deepEqual(heard(), []);
});

test('what an earlier version stored does not matter', async () => {
  for (const [n, value] of ['0f3b9c1e-aaaa', '7', '{"a":1}', 'null', '[1,null]'].entries()) {
    store.set('deft-call-rang', value);
    await ringForCall({ ...ring, huddle_id: `new${n}` }, '#yard');
    await ringForCall({ ...ring, huddle_id: `new${n}` }, '#yard');
  }
  assert.equal(heard().length, 5);
});

test('a browser that refuses storage still rings, and once in a page', async () => {
  const refuse = () => { throw new DOMException('refused', 'SecurityError'); };
  put('localStorage', { getItem: refuse, setItem: refuse });
  focused = true;
  await ringForCall({ ...ring, huddle_id: 'r1' }, '#yard');
  await ringForCall({ ...ring, huddle_id: 'r1' }, '#yard');
  assert.deepEqual(heard(), ['chime']);
  Object.defineProperty(globalThis, 'localStorage', { get: refuse, configurable: true });
  await ringForCall({ ...ring, huddle_id: 'r2' }, '#yard');
  assert.deepEqual(heard(), ['chime', 'chime']);
  // Full: it is read, but nothing can be kept.
  put('localStorage', { getItem: () => null, setItem: refuse });
  await ringForCall({ ...ring, huddle_id: 'r3' }, '#yard');
  assert.deepEqual(heard(), ['chime', 'chime', 'chime']);
  // The turn that tabs take is refused too.
  (navigator as any).locks.request = async () => refuse();
  await ringForCall({ ...ring, huddle_id: 'r4' }, '#yard');
  assert.deepEqual(heard(), ['chime', 'chime', 'chime', 'chime']);
});

test('the worker started again asks the open pages before it rings', async () => {
  focused = true;
  await ringForCall(ring, '#yard');
  startWorker();
  await push(server);
  assert.deepEqual([heard(), alerts.size, asked], [['chime'], 1, 1]);
  // It knows now; a call the page has not rung for rings.
  await push(server);
  assert.equal(asked, 1);
  await push({ ...server, tag: 'huddle-h2' });
  assert.deepEqual(heard(), ['chime', 'worker']);
  // A page that does not answer holds the alert only for a moment, and other alerts ask nobody.
  page = null;
  await push({ ...server, tag: 'huddle-h3' });
  assert.deepEqual(heard(), ['chime', 'worker', 'worker']);
  await push({ title: 'Kai Moreno', tag: 'deft-attention-1' });
  assert.deepEqual([heard().length, asked], [4, 3]);
});

test('a page that rang and is no longer in front still answers the worker started again', async () => {
  for (const front of [true, false]) {
    focused = front;
    const call = `f${front}`;
    await ringForCall({ ...ring, huddle_id: call }, '#yard');
    focused = false;
    startWorker();
    alerts.clear(); sounds = []; asked = 0;
    await push({ ...server, tag: `huddle-${call}` });
    assert.deepEqual([heard(), alerts.size, asked], [[], 1, 1]);
  }
});

test('one yes is enough, whoever else is silent; once all have said no the alert does not wait', async () => {
  clock = () => 0;
  other = () => {};
  focused = true;
  await ringForCall(ring, '#yard');
  startWorker();
  await push(server);
  assert.deepEqual(heard(), ['chime']);
  other = saysNo;
  await push({ ...server, tag: 'huddle-h2' });
  assert.deepEqual(heard(), ['chime', 'worker']);
  // A window that cannot be asked counts as a no.
  other = () => { throw new Error('gone'); };
  await push({ ...server, tag: 'huddle-h3' });
  assert.deepEqual(heard(), ['chime', 'worker', 'worker']);
});

test('rung by an alert with the sound blocked, closed before the push: no second sound', async () => {
  audio = false;
  await ringForCall(ring, '#yard');
  assert.deepEqual(heard(), ['worker']);
  alerts.clear();
  await push(server);
  assert.deepEqual([heard(), asked], [['worker'], 0]);
  alerts.clear();
  startWorker();
  await push(server);
  assert.deepEqual([heard(), asked], [['worker'], 1]);
});

for (const how of ['missing', 'refused'] as const) {
  test(`the turn that tabs take is ${how}: a call rings once, and the worker started again hears that it rang`, async () => {
    if (how === 'missing') delete (navigator as any).locks;
    else (navigator as any).locks.request = async () => { throw new DOMException('refused', 'SecurityError'); };
    focused = true;
    await ringForCall(ring, '#yard');
    await ringForCall(ring, '#yard');
    assert.deepEqual(heard(), ['chime']);
    startWorker();
    await push(server);
    assert.deepEqual([heard(), asked], [['chime'], 1]);
  });
}

test('the worker keeps the last fifty calls', async () => {
  for (let n = 1; n <= 60; n += 1) listeners.message!({ data: { type: 'deft-call-rang', tag: `huddle-k${n}` } });
  for (const n of [10, 11, 60]) await push({ ...server, tag: `huddle-k${n}` });
  assert.deepEqual([...alerts.values()].map((one) => one.options.silent), [false, true, true]);
});

const sessionEnds = async () => { clearSessionLocalData(); await new Promise((resolve) => { setTimeout(resolve, 0); }); await forgetting; };

test('what rang is forgotten when the session ends, so it rings for the next person, on the page and by the server', async () => {
  sessionHeldBy('u-ana');
  await ringForCall(ring, '#yard');
  await push({ title: 'Ana', tag: 'deft-attention-1' });
  assert.deepEqual([heard(), alerts.size], [['chime', 'worker'], 2]);
  await sessionEnds();
  assert.deepEqual([[...store.keys()], [...alerts.keys()]], [[], ['worker:deft-attention-1']]);
  sessionHeldBy('u-ben');
  sounds = [];
  await push(server);
  assert.deepEqual(heard(), ['worker']);
  await sessionEnds();
  sessionHeldBy('u-cleo');
  sounds = [];
  await Promise.all([ringForCall(ring, '#yard'), ringForCall(ring, '#yard')]);
  await push(server);
  assert.deepEqual(heard(), ['chime'], 'once in two tabs of one person');
});

test('it is forgotten in a page whose browser refuses storage', async () => {
  const refuse = () => { throw new DOMException('refused', 'SecurityError'); };
  put('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
  focused = true;
  sessionHeldBy('u-ana');
  await ringForCall({ ...ring, huddle_id: 'p1' }, '#yard');
  await sessionEnds();
  await ringForCall({ ...ring, huddle_id: 'p1' }, '#yard');
  assert.deepEqual(heard(), ['chime', 'chime']);
});

test('a tab that opens before anybody is signed in there leaves what rang in the others', async () => {
  sessionHeldBy('u-ana');
  await ringForCall(ring, '#yard');
  sessionHeldBy(undefined);
  await sessionEnds();
  await ringForCall(ring, '#yard');
  assert.deepEqual(heard(), ['chime']);
});

/** A tab that opens with this person signed in. */
const opensFor = async (person: string | undefined) => {
  stop(); sessionHeldBy(undefined);
  stop = answerCallWorker();
  sessionHeldBy(person);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  await forgetting;
};
for (const stopped of [false, true]) for (const how of ['only closed the tab', 'let the session run out']) {
  test(`what rang counts for nothing for the next person when the one before ${how}${stopped ? ', the worker stopped since' : ''}`, async () => {
    await opensFor('u-ana');
    await ringForCall(ring, '#yard');
    await push({ ...server, tag: 'huddle-h2' });
    await push({ title: 'Ana', tag: 'deft-attention-1' });
    assert.equal(alerts.size, 3);
    if (stopped) startWorker();
    // A page finds nobody signed in and forgets nothing: the same person may come back.
    if (how !== 'only closed the tab') { sessionHeldBy(undefined); await sessionEnds(); }
    sounds = [];
    await opensFor('u-ana');
    await ringForCall(ring, '#yard');
    assert.deepEqual([heard(), alerts.size], [[], 3], 'the same person is not rung for again');

    await opensFor('u-ben');
    assert.deepEqual([...alerts.keys()], ['worker:deft-attention-1']);
    await push(server);
    assert.deepEqual(heard(), ['worker']);
    alerts.clear();
    await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard');
    assert.deepEqual(heard(), ['worker', 'chime']);
    assert.deepEqual([...store], [['deft-call-rang', JSON.stringify({ person: 'u-ben', calls: ['h2'] })]], 'ids only');
  });
}

test('a page that does not know the person yet rings once, and keeps that to itself until it does', async () => {
  focused = true;
  await ringForCall(ring, '#yard');
  await ringForCall(ring, '#yard');
  assert.deepEqual([heard(), [...store]], [['chime'], []]);
  sessionHeldBy('u-ana');
  await ringForCall(ring, '#yard');
  assert.deepEqual([heard(), [...store]], [['chime'], [['deft-call-rang', JSON.stringify({ person: 'u-ana', calls: ['h1'] })]]]);
  // Without a person again: what is stored stays that person's.
  sessionHeldBy(undefined);
  await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard');
  assert.deepEqual([heard().length, [...store]], [2, [['deft-call-rang', JSON.stringify({ person: 'u-ana', calls: ['h1'] })]]]);
  // The next one signs in where the page never knew the one before.
  await sessionEnds();
  sessionHeldBy('u-ben');
  for (const huddle_id of ['h1', 'h2']) await ringForCall({ ...ring, huddle_id }, '#yard');
  assert.deepEqual([heard().length, [...store]], [4, [['deft-call-rang', JSON.stringify({ person: 'u-ben', calls: ['h1', 'h2'] })]]]);
});

test('an entry that names no person counts for nothing, and nobody takes it over', async () => {
  focused = true;
  for (const [n, person] of [undefined, 'u-ana'].entries()) {
    await sessionEnds();
    store.set('deft-call-rang', JSON.stringify({ calls: ['h1', 'h9'] }));
    if (person) await opensFor(person);
    await ringForCall({ ...ring, huddle_id: 'h1' }, '#yard');
    assert.equal(heard().length, n + 1);
  }
  assert.deepEqual([...store], [['deft-call-rang', JSON.stringify({ person: 'u-ana', calls: ['h1'] })]]);
});

test('the worker itself keeps calls apart by person, where the browser refuses storage', async () => {
  const refuse = () => { throw new DOMException('refused', 'SecurityError'); };
  put('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
  focused = true;
  await opensFor('u-ana');
  await ringForCall({ ...ring, huddle_id: 'w1' }, '#yard');
  await push({ ...server, tag: 'huddle-w1' });
  assert.deepEqual([heard(), alerts.size], [['chime'], 1]);
  // The page of the next person is a new one, which has not rung.
  page = null; clock = () => 0;
  registration.active.postMessage({ type: 'deft-calls-for', person: 'u-ben' });
  await forgetting;
  assert.equal(alerts.size, 0);
  other = saysNo; open = false;
  await push({ ...server, tag: 'huddle-w1' });
  assert.deepEqual(heard(), ['chime', 'worker']);
});
