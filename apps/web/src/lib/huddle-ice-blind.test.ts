import assert from 'node:assert/strict';
import test from 'node:test';
import { HUDDLE_ICE_TIMEOUT_MS, parseIceServers, fetchHuddleIceServers, huddlePeerOptions } from './huddle-ice.js';

// Public-contract tests written blind; no real credentials or network.
const servers = [{ urls: ['stun:stun.example.invalid'] }, {
  urls: ['turn:relay.example.invalid:3478', 'turns:relay.example.invalid:5349'],
  username: 'fake-user', credential: 'fake-credential',
}];
const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('timeout constant is finite and positive', () => {
  assert.ok(Number.isFinite(HUDDLE_ICE_TIMEOUT_MS) && HUDDLE_ICE_TIMEOUT_MS > 0);
});
test('parses usable STUN and authenticated TURN servers', () => {
  assert.deepEqual(parseIceServers({ ice_servers: servers }), servers);
});
for (const [name, body] of Object.entries({
  null: null, array: [], string: 'oops', empty: {},
  'null servers': { ice_servers: null }, 'object servers': { ice_servers: {} },
  'empty servers': { ice_servers: [] }, 'null entry': { ice_servers: [null] },
  'unsafe URLs': { ice_servers: [{ urls: ['https://bad.invalid', 'javascript:alert(1)'] }] },
  'non-string URLs': { ice_servers: [{ urls: [null, 4, {}] }] },
  'empty URLs': { ice_servers: [{ urls: [] }] },
})) {
  test(`invalid body returns null: ${name}`, () => assert.equal(parseIceServers(body), null));
}
test('mixed entries retain usable servers and exclude unsupported URL schemes', () => {
  const body = { ice_servers: [null, false, { urls: ['https://bad.invalid'] }, {
    urls: ['stun:stun.example.invalid', 'javascript:bad()', 4, null],
  }] };
  assert.deepEqual(parseIceServers(body), [{ urls: ['stun:stun.example.invalid'] }]);
});
test('peer options use supplied servers or empty options for null', () => {
  assert.deepEqual(huddlePeerOptions(servers), { config: { iceServers: servers } });
  assert.deepEqual(huddlePeerOptions(null), {});
});
test('fetch uses exact endpoint and returns parsed servers', async () => {
  const paths: string[] = [];
  const result = await fetchHuddleIceServers(async path => { paths.push(path); return reply({ ice_servers: servers }); });
  assert.deepEqual(paths, ['/api/huddles/ice-servers']);
  assert.deepEqual(result, servers);
});
for (const [name, getter] of Object.entries({
  'non-ok': async () => reply({ ice_servers: servers }, false),
  'sync throw': () => { throw new Error('made-up transport error'); },
  rejection: async () => { throw new Error('made-up rejection'); },
  'bad JSON': async () => ({ ok: true, json: async () => { throw new SyntaxError('bad JSON'); } }) as unknown as Response,
  'unusable body': async () => reply({ ice_servers: [{ urls: ['data:bad'] }] }),
})) {
  test(`fetch safely returns null: ${name}`, async () => {
    assert.equal(await fetchHuddleIceServers(getter, 30), null);
  });
}
test('timeout bounds a request that never settles', { timeout: 1000 }, async () => {
  // Keep the process alive if the implementation uses an unref'ed timeout.
  const keepAlive = setTimeout(() => {}, 900);
  try { assert.equal(await fetchHuddleIceServers(() => new Promise(() => {}), 15), null); }
  finally { clearTimeout(keepAlive); }
});
test('timeout also bounds a JSON parser that never settles', { timeout: 1000 }, async () => {
  const keepAlive = setTimeout(() => {}, 900);
  try {
    assert.equal(await fetchHuddleIceServers(async () => ({ ok: true, json: () => new Promise(() => {}) }) as Response, 15), null);
  } finally { clearTimeout(keepAlive); }
});
test('late request rejection after timeout is handled', { timeout: 1000 }, async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    assert.equal(await fetchHuddleIceServers(() => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error('late made-up error')), 40);
    }), 5), null);
    await delay(70);
    assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', listener); }
});
test('late successful response stays timed out', { timeout: 1000 }, async () => {
  const result = await fetchHuddleIceServers(() => new Promise(resolve => {
    setTimeout(() => resolve(reply({ ice_servers: servers })), 40);
  }), 5);
  assert.equal(result, null);
  await delay(60);
});
