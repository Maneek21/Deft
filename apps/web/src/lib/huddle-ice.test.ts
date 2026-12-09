/**
 * Run: pnpm --filter @deft/web exec tsx --test src/lib/huddle-ice.test.ts
 *
 * The servers a call connects through (GET /api/huddles/ice-servers). A call
 * must never wait long on them or fail because of them: anything but a good
 * answer leaves the browser's peers on their built-in STUN servers, as before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HUDDLE_ICE_TIMEOUT_MS,
  fetchHuddleIceServers,
  huddlePeerOptions,
  parseIceServers,
} from './huddle-ice';

const RELAY = {
  ice_servers: [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
  ],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('a good answer gives the servers, and asks the call servers route', async () => {
  const paths: string[] = [];
  const servers = await fetchHuddleIceServers(async (path) => { paths.push(path); return json(RELAY); });
  assert.deepEqual(paths, ['/api/huddles/ice-servers']);
  assert.deepEqual(servers, RELAY.ice_servers);
});

test('a refused, broken or failed answer gives null, so the call keeps the built-in servers', async () => {
  assert.equal(await fetchHuddleIceServers(async () => json({ error: 'no' }, 401)), null);
  assert.equal(await fetchHuddleIceServers(async () => new Response('not json')), null);
  assert.equal(await fetchHuddleIceServers(async () => json({ ice_servers: [] })), null);
  assert.equal(await fetchHuddleIceServers(async () => { throw new TypeError('offline'); }), null);
});

test('a slow answer gives null after the time limit, so starting a call never hangs on it', async () => {
  assert.ok(HUDDLE_ICE_TIMEOUT_MS > 0 && HUDDLE_ICE_TIMEOUT_MS <= 5_000);
  const started = Date.now();
  const result = await fetchHuddleIceServers(() => new Promise<Response>(() => {}), 30);
  assert.equal(result, null);
  assert.ok(Date.now() - started < 1_000);
});

test('only addresses a browser accepts are kept, and strings become lists', () => {
  assert.deepEqual(parseIceServers({
    ice_servers: [
      { urls: 'stun:stun.example.test:3478' },
      { urls: ['turn:relay.example.test:3478', 'javascript:alert(1)', 'https://example.test', 4, 'turn:', 'turn:relay.example.test:70000'], username: 'u', credential: 'c' },
      { urls: ['http://example.test'] },
      { urls: ['stun:stun.example.test:3478?transport=udp', 'turns:relay.example.test:443?transport=tcp'], username: 'u', credential: 'c' },
      null,
      'text',
    ],
  }), [
    { urls: ['stun:stun.example.test:3478'] },
    { urls: ['turn:relay.example.test:3478'], username: 'u', credential: 'c' },
    { urls: ['turns:relay.example.test:443?transport=tcp'], username: 'u', credential: 'c' },
  ]);
  for (const body of [null, {}, { ice_servers: 'x' }, { ice_servers: [{ urls: ['https://example.test'] }] }, []]) {
    assert.equal(parseIceServers(body), null, JSON.stringify(body));
  }
});

test('a bracketed host must be a real IPv6 address', () => {
  assert.deepEqual(parseIceServers({
    ice_servers: [{
      urls: ['turn:[2001:db8::1]:3478', 'turn:[::::]:3478', 'turn:[abcd]:3478', 'turn:[1.2.3.4]:3478', 'turn:[]:3478'],
      username: 'u',
      credential: 'c',
    }],
  }), [{ urls: ['turn:[2001:db8::1]:3478'], username: 'u', credential: 'c' }]);
  assert.equal(parseIceServers({ ice_servers: [{ urls: ['turn:[::::]:3478'], username: 'u', credential: 'c' }] }), null);
});

test('a relay without credentials is dropped, since the browser would refuse the whole configuration', () => {
  assert.deepEqual(parseIceServers({
    ice_servers: [
      { urls: ['turn:relay.example.test:3478', 'stun:relay.example.test:3478'] },
      { urls: ['turn:relay.example.test:3478'], username: 7, credential: 'c' },
      { urls: ['turn:relay.example.test:3478'], username: 'u', credential: '' },
    ],
  }), [{ urls: ['stun:relay.example.test:3478'] }]);
  assert.equal(parseIceServers({ ice_servers: [{ urls: ['turn:relay.example.test:3478'] }] }), null);
});

test('peer options carry the servers when known, and nothing otherwise (simple-peer keeps its defaults)', () => {
  assert.deepEqual(huddlePeerOptions(RELAY.ice_servers), { config: { iceServers: RELAY.ice_servers } });
  assert.deepEqual(huddlePeerOptions(null), {});
});
