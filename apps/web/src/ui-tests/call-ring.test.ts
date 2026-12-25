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
import { ringForCall } from '@/lib/call-ring';

type Shown = { title: string; options: { tag: string; silent?: boolean; body?: string; data?: { url: string } } };
/** What the person hears: a page's chime, or a browser alert that is new and not silent. */
let sounds: string[] = [];
let alerts = new Map<string, Shown>();
let focused = false, permission = 'granted', audio = true, worker = true;
let listeners: Record<string, (event: any) => void> = {};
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
  active: { postMessage: (data: unknown) => listeners.message?.({ data }) },
  showNotification: async (title: string, options: Shown['options']) => show('worker', title, options),
  getNotifications: async ({ tag }: { tag: string }) => [...alerts].filter(([key]) => key === `worker:${tag}`).map(([, shown]) => shown),
};
async function push(payload: unknown) {
  let done: unknown;
  listeners.push!({ data: { json: () => payload }, waitUntil: (work: unknown) => { done = work; } });
  await done;
}
const server = { title: 'Kai Moreno started a huddle', body: 'Open Deft to review.', url: '/chat?space=s1', tag: 'huddle-h1' };
const ring = { huddle_id: 'h1', space_id: 's1', created_by_name: 'Kai Moreno' };

beforeEach(() => {
  sounds = []; alerts = new Map(); focused = false; permission = 'granted'; audio = true; worker = true; listeners = {};
  vm.runInNewContext(readFileSync(new URL('../../public/deft-sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (name: string, listener: (event: any) => void) => { listeners[name] = listener; }, registration, location: { origin: 'https://deft.test' } }, URL, Set,
  });
  const store = new Map<string, string>();
  put('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } });
  let turn = Promise.resolve();
  put('navigator', {
    serviceWorker: { getRegistration: async () => (worker ? registration : undefined) },
    locks: { request: (_name: string, run: () => Promise<void>) => { const mine = turn.then(run); turn = mine.catch(() => {}); return mine; } },
  });
  put('document', { hasFocus: () => focused });
  put('Notification', class { static get permission() { return permission; } onclick = null; close() {} constructor(title: string, options: Shown['options']) { show('page', title, options); } });
  const tone = () => ({ frequency: {}, connect() {}, start() { sounds.push('chime'); }, stop() {} });
  put('AudioContext', class {
    state = audio ? 'running' : 'suspended'; currentTime = 0; destination = {};
    createGain = () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} });
    createOscillator = tone;
    resume = () => new Promise(() => {});
    close = async () => {};
  });
});
afterEach(() => { for (const [name, was] of saved) { if (was) Object.defineProperty(globalThis, name, was); else delete (globalThis as any)[name]; } saved.clear(); });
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

test('three tabs ring once, and the next call rings again', async () => {
  await Promise.all([1, 2, 3].map(() => ringForCall(ring, '#yard')));
  assert.deepEqual([heard(), alerts.size], [['chime'], 1]);
  await ringForCall({ ...ring, huddle_id: 'h2' }, '#yard');
  await push({ ...server, tag: 'huddle-h2' });
  assert.deepEqual([heard(), alerts.size], [['chime', 'chime'], 2]);
});

test('no page open: the server rings; also for another alert than a call', async () => {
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
