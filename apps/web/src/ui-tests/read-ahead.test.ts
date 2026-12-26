import assert from 'node:assert/strict';
import test, { beforeEach, mock } from 'node:test';
import { api, hasReadAhead } from '../lib/api';
import { CLIENT_ERROR_PATH, resetErrorTelemetryForTest } from '../lib/error-telemetry';
import { firstReadsFor } from '../lib/first-reads';

// A read started ahead of the screen that needs it (api.readAhead) and the first get of the same path.
const PATH = '/api/messages/room-1';
const session = (org = 'org', sid = 'one') => `h.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: org, sid })).toString('base64url')}.s`;

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value); },
  removeItem: (key: string) => { stored.delete(key); },
};
Object.assign(globalThis, { window: { location: { pathname: '/chat', search: '', href: '/chat' }, localStorage: storage, dispatchEvent: () => true }, localStorage: storage, sessionStorage: storage });

type Send = (signal: AbortSignal | null) => Response | Promise<Response>;
/** Answers each request for PATH with the next of `sends` (the last one again after that) and lists every request. */
function serve(...sends: Send[]) {
  const asked: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    asked.push(pathname);
    if (pathname !== PATH) return new Response('{}');
    const send = sends.length > 1 ? sends.shift()! : sends[0]!;
    return send(init?.signal ?? null);
  });
  return { asked, count: (path = PATH) => asked.filter((one) => one === path).length };
}
const says = (text: string, status = 200): Send => () => new Response(JSON.stringify({ text }), { status });
const lost: Send = () => { throw new TypeError('Failed to fetch'); };
/** Time for an answer that is there to be read out. */
const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
const read = async () => { const response = await api.get(PATH); return { status: response.status, ...(await response.json()) }; };

beforeEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  resetErrorTelemetryForTest();
  stored.clear();
  api.clearTokens();
  api.setTokens(session(), session());
});

test('the first get takes the answer, the next one asks', async () => {
  const { count } = serve(says('ahead'), says('later'));
  assert.equal(hasReadAhead(PATH), false);
  api.readAhead(PATH);
  assert.equal(hasReadAhead(PATH), true, 'while it is on its way');
  await settle();
  assert.equal(hasReadAhead(PATH), true, 'and until it is taken');
  assert.deepEqual(await read(), { status: 200, text: 'ahead' });
  assert.equal(hasReadAhead(PATH), false);
  assert.equal(count(), 1);
  assert.deepEqual(await read(), { status: 200, text: 'later' });
});

test('a read ahead that never answers ends at the time limit of the sign-in check, and the get asks again', async () => {
  const limits: { ms: number; end: () => void }[] = [];
  mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    limits.push({ ms, end: () => controller.abort(new DOMException('Timed out', 'TimeoutError')) });
    return controller.signal;
  });
  const { count } = serve((signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); }), says('asked again'));
  api.readAhead(PATH);
  const answer = read();
  await settle();
  assert.deepEqual(limits.map(({ ms }) => ms), [10_000], 'the read ahead has a time limit');
  limits[0]!.end();
  assert.deepEqual(await answer, { status: 200, text: 'asked again' });
  assert.equal(count(), 2);
});

test('dropped reads are asked again, also when they answer later', async () => {
  let answer = (_: Response) => {};
  serve(() => new Promise((resolve) => { answer = resolve; }), says('asked again'));
  api.readAhead(PATH);
  await settle();
  api.dropReadsAhead();
  answer(new Response('{"text":"from before"}'));
  await settle();
  assert.deepEqual(await read(), { status: 200, text: 'asked again' });
});

test('a read ahead is sent once when the network fails; the get keeps its retries', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { count } = serve(lost);
  api.readAhead(PATH);
  for (let second = 0; second < 5; second += 1) { await settle(); mock.timers.tick(1000); }
  assert.equal(count(), 1, 'the read ahead is not repeated');
  const refused = assert.rejects(api.get(PATH), TypeError);
  for (let second = 0; second < 5; second += 1) { await settle(); mock.timers.tick(1000); }
  await refused;
  assert.equal(count(), 4, 'the get is sent three times');
});

test('a read that asks for no retry is sent once when the network fails, and a failure of the server is still reported', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { count } = serve(lost);
  const refused = assert.rejects(api.fetch(PATH, { once: true }), TypeError);
  for (let second = 0; second < 5; second += 1) { await settle(); mock.timers.tick(1000); }
  await refused;
  assert.equal(count(), 1);
  const busy = serve(says('busy', 503));
  assert.equal((await api.fetch(PATH, { once: true })).status, 503);
  assert.equal(busy.count(), 1);
  assert.equal(busy.count(CLIENT_ERROR_PATH), 1);
});

test('a 429 is handed to the get and not asked again at once', async () => {
  const { count } = serve(says('Slow down', 429), says('asked again'));
  api.readAhead(PATH);
  await settle();
  assert.deepEqual(await read(), { status: 429, text: 'Slow down' });
  assert.equal(count(), 1);
});

test('any other refusal is asked again, so someone added to the room since sees it', async () => {
  for (const status of [400, 403, 404, 500, 503]) {
    const { count } = serve(says('No', status), says('now a member'));
    api.readAhead(PATH);
    await settle();
    assert.deepEqual(await read(), { status: 200, text: 'now a member' }, String(status));
    assert.equal(count(), 2);
    mock.restoreAll();
  }
});

test('an answer older than the limit is asked again', async () => {
  let now = 1_000_000;
  mock.method(Date, 'now', () => now);
  for (const [age, expected] of [[5_000, 'ahead'], [5_001, 'later']] as const) {
    serve(says('ahead'), says('later'));
    api.readAhead(PATH);
    await settle();
    now += age;
    assert.equal((await read()).text, expected, `${age} ms`);
  }
});

test('an answer nobody used is dropped after the limit', async () => {
  // Only the timer moves, not the clock: what is asked again was no longer kept.
  mock.timers.enable({ apis: ['setTimeout'] });
  const { count } = serve(says('ahead'), says('later'));
  api.readAhead(PATH);
  await settle();
  mock.timers.tick(5_000);
  assert.equal((await read()).text, 'later');
  assert.equal(count(), 2);
});

test('the limit of a used answer does not drop a newer read of the same path', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { count } = serve(says('first'), says('second'), says('third'));
  api.readAhead(PATH);
  await settle();
  await read();
  mock.timers.tick(3_000);
  api.readAhead(PATH);
  await settle();
  mock.timers.tick(2_000);
  assert.equal((await read()).text, 'second');
  assert.equal(count(), 2);
});

test('a second read ahead of a path does nothing in the same session, and asks in another', async () => {
  const { count } = serve(says('first'), says('second'));
  api.readAhead(PATH);
  api.readAhead(PATH);
  await settle();
  api.readAhead(PATH);
  await settle();
  assert.equal(count(), 1);
  api.setTokens(session('org', 'two'), session('org', 'two'));
  api.readAhead(PATH);
  await settle();
  assert.equal(count(), 2);
  assert.equal((await read()).text, 'second');
});

test('another workspace with the same user id gets no answer from the first', async () => {
  serve(says('first workspace'), says('second workspace'));
  api.readAhead(PATH);
  await settle();
  api.setTokens(session('other-org'), session('other-org'));
  assert.equal((await read()).text, 'second workspace');
});

test('a failed read ahead sends no error report; the get that fails sends one', async () => {
  const { count } = serve(says('Down', 500), says('fine'), says('Down', 502));
  api.readAhead(PATH);
  await settle();
  assert.equal((await read()).text, 'fine');
  assert.equal(count(CLIENT_ERROR_PATH), 0, 'the screen got its answer: nothing to report');
  assert.equal((await read()).status, 502);
  assert.equal(count(CLIENT_ERROR_PATH), 1);
});

test('a room id in the address is at most 128 characters', () => {
  const longest = 'a'.repeat(128);
  assert.deepEqual(firstReadsFor('/chat', `?space=${longest}`), ['/api/spaces', `/api/messages/${longest}`]);
  assert.deepEqual(firstReadsFor('/chat', `?space=${longest}a`), []);
});
