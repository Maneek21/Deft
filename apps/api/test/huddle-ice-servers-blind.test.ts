import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_STUN_SERVERS, TURN_CACHE_MS, TURN_CREDENTIAL_TTL_SECONDS,
  TURN_FAILURE_BACKOFF_MS, turnSettings, createIceServerSource,
} from '../src/lib/huddle-ice-servers.js';

// Written from the external spec, without reading implementation or prior tests.
const TOKEN = 'blind-fake-secret-47';
const configured = (extra = {}) => ({
  CLOUDFLARE_TURN_KEY_ID: 'blind_key-1',
  CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN,
  ...extra,
});
const relay = (host = 'relay.example.invalid') => ({
  urls: [`turn:${host}:3478`, `turns:${host}:5349`],
  username: 'made-up-user', credential: 'made-up-credential',
});
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function fixture(fetcher: (...args: any[]) => any, env = configured()) {
  let clock = 1_000_000;
  const logs: unknown[][] = [];
  const source = createIceServerSource({
    env, fetch: fetcher as typeof fetch, now: () => clock,
    log: ((...args: unknown[]) => logs.push(args)) as any,
  });
  return { source, logs, env, advance: (ms: number) => { clock += ms; } };
}

test('documented STUN defaults and ten-minute cache constant', () => {
  assert.deepEqual(DEFAULT_STUN_SERVERS, [{ urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }]);
  assert.equal(TURN_CACHE_MS, 600_000);
  assert.ok(TURN_CREDENTIAL_TTL_SECONDS > 0);
  assert.ok(TURN_FAILURE_BACKOFF_MS > 0);
});

for (const [name, extra] of Object.entries({
  'missing key': { CLOUDFLARE_TURN_KEY_ID: '' },
  'blank key': { CLOUDFLARE_TURN_KEY_ID: ' \t ' },
  'missing token': { CLOUDFLARE_TURN_KEY_API_TOKEN: '' },
  'blank token': { CLOUDFLARE_TURN_KEY_API_TOKEN: '\n \t' },
  'path injection': { CLOUDFLARE_TURN_KEY_ID: '../other' },
  'query injection': { CLOUDFLARE_TURN_KEY_ID: 'key?x=y' },
  'oversized key': { CLOUDFLARE_TURN_KEY_ID: 'k'.repeat(129) },
  'unicode key': { CLOUDFLARE_TURN_KEY_ID: 'clé' },
})) {
  test(`unset settings: ${name} never fetches`, async () => {
    let calls = 0;
    const f = fixture(() => { calls++; throw new Error('must not fetch'); }, configured(extra));
    assert.equal(turnSettings(f.env), null);
    assert.deepEqual(await f.source(), DEFAULT_STUN_SERVERS);
    assert.equal(calls, 0);
  });
}

// Adjusted after Sol review round 1 (the override is for a stand-in on this machine, outside production only):
// an override anywhere else is ignored, so the token goes only to Cloudflare. [::1] is this machine, so it is honoured.
for (const apiUrl of ['http://remote.example.invalid/v1', 'https://api.example.invalid/v1/', 'HTTPS://API.EXAMPLE.INVALID/v1', 'ftp://localhost/v1', 'javascript:alert(1)', 'https://', 'http://localhost.attacker.invalid/v1']) {
  test(`an API override off this machine is ignored, and the token goes only to Cloudflare: ${apiUrl}`, async () => {
    const urls: string[] = [];
    const f = fixture((url) => { urls.push(String(url)); return response({ iceServers: [relay()] }); }, configured({ CLOUDFLARE_REALTIME_API_URL: apiUrl }));
    assert.equal(turnSettings(f.env)?.apiUrl, 'https://rtc.live.cloudflare.com/v1');
    assert.deepEqual(await f.source(), [relay()]);
    assert.deepEqual(urls.map((url) => new URL(url).origin), ['https://rtc.live.cloudflare.com']);
  });
}

for (const apiUrl of [undefined, 'http://localhost:8080/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1/']) {
  test(`configured request uses the documented protocol: ${apiUrl ?? 'default'}`, async () => {
    const requests: any[][] = [];
    const f = fixture((...args) => { requests.push(args); return response({ iceServers: [relay()] }); }, configured(apiUrl ? { CLOUDFLARE_REALTIME_API_URL: apiUrl } : {}));
    assert.deepEqual(await f.source(), [relay()]);
    assert.equal(requests.length, 1);
    const [url, init] = requests[0]!;
    const expected = new URL(`${(apiUrl ?? 'https://rtc.live.cloudflare.com/v1').replace(/\/$/, '')}/turn/keys/blind_key-1/credentials/generate-ice-servers`);
    assert.equal(new URL(String(url)).href, expected.href);
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(init.body), { ttl: TURN_CREDENTIAL_TTL_SECONDS });
    assert.ok(init.signal instanceof AbortSignal, 'request must have a timeout signal');
    assert.equal(f.logs.length, 0);
  });
}

test('cache is reused before expiry and refreshed exactly at expiry', async () => {
  let calls = 0;
  const f = fixture(() => response({ iceServers: [relay(`relay-${++calls}.example.invalid`)] }));
  const first = await f.source();
  f.advance(TURN_CACHE_MS - 1);
  assert.deepEqual(await f.source(), first);
  assert.equal(calls, 1);
  f.advance(1);
  assert.notDeepEqual(await f.source(), first);
  assert.equal(calls, 2);
});

test('concurrent successful callers share one fetch', async () => {
  let calls = 0;
  const pending = deferred<Response>();
  const f = fixture(() => { calls++; return pending.promise; });
  const results = Array.from({ length: 8 }, () => f.source());
  pending.resolve(response({ iceServers: [relay()] }));
  for (const result of await Promise.all(results)) assert.deepEqual(result, [relay()]);
  assert.equal(calls, 1);
});

test('rejected shared request logs once and retries exactly at backoff boundary', async () => {
  let calls = 0;
  const pending = deferred<Response>();
  const f = fixture(() => { calls++; return calls === 1 ? pending.promise : response({ iceServers: [relay()] }); });
  const requests = Array.from({ length: 8 }, () => f.source());
  pending.reject(new Error(`https://bad.invalid/${TOKEN}?token=${TOKEN}`));
  for (const result of await Promise.all(requests)) assert.deepEqual(result, DEFAULT_STUN_SERVERS);
  assert.equal(calls, 1);
  assert.equal(f.logs.length, 1);
  assert.ok(!JSON.stringify(f.logs).includes(TOKEN));
  f.advance(TURN_FAILURE_BACKOFF_MS - 1);
  assert.deepEqual(await f.source(), DEFAULT_STUN_SERVERS);
  assert.equal(calls, 1);
  f.advance(1);
  assert.deepEqual(await f.source(), [relay()]);
  assert.equal(calls, 2);
});

for (const [name, change] of Object.entries({
  key: { CLOUDFLARE_TURN_KEY_ID: 'changed_key' },
  token: { CLOUDFLARE_TURN_KEY_API_TOKEN: 'different-fake-secret' },
  endpoint: { CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:8081/v1' },
})) {
  test(`${name} change does not reuse prior cached credentials`, async () => {
    let calls = 0;
    const f = fixture(() => response({ iceServers: [relay(`relay-${++calls}.example.invalid`)] }));
    const first = await f.source();
    Object.assign(f.env, change);
    assert.notDeepEqual(await f.source(), first);
    assert.equal(calls, 2);
  });
}

for (const [name, fetcher] of Object.entries({
  'HTTP error containing secret': () => new Response(`error ${TOKEN}`, { status: 403 }),
  'throw containing secret': () => { throw new Error(`request ${TOKEN} failed`); },
  'invalid JSON': () => new Response('{ broken JSON'),
  'null JSON': () => response(null),
  'empty array': () => response({ iceServers: [] }),
  'STUN only': () => response({ iceServers: [{ urls: ['stun:stun.example.invalid'] }] }),
  'missing username': () => response({ iceServers: [{ urls: ['turn:relay.example.invalid'], credential: 'fake' }] }),
  'missing credential': () => response({ iceServers: [{ urls: ['turn:relay.example.invalid'], username: 'fake' }] }),
  'non-string credentials': () => response({ iceServers: [{ urls: ['turn:relay.example.invalid'], username: {}, credential: [] }] }),
  'hostile shape': () => response({ iceServers: { urls: ['turn:relay.example.invalid'], __proto__: null } }),
})) {
  test(`failure falls back, logs once and backs off: ${name}`, async () => {
    let calls = 0;
    const f = fixture(() => { calls++; return fetcher(); });
    assert.deepEqual(await f.source(), DEFAULT_STUN_SERVERS);
    assert.deepEqual(await f.source(), DEFAULT_STUN_SERVERS);
    assert.equal(calls, 1);
    assert.equal(f.logs.length, 1);
    assert.ok(!JSON.stringify(f.logs).includes(TOKEN));
  });
}

test('mixed URL values pass through only supported string schemes', async () => {
  const f = fixture(() => response({ iceServers: [{
    ...relay(), urls: ['turn:relay.example.invalid', 'turns:secure.example.invalid', 'stun:stun.example.invalid', 'https://bad.invalid', 'javascript:bad()', 42, null, {}],
  }] }));
  const servers = await f.source();
  assert.deepEqual(servers, [{ ...relay(), urls: ['turn:relay.example.invalid', 'turns:secure.example.invalid', 'stun:stun.example.invalid'] }]);
});

for (const field of ['urls', 'username', 'credential']) {
  test(`provider cannot echo the API token through ${field}`, async () => {
    const server: any = relay();
    server[field] = field === 'urls' ? [`turn:${TOKEN}.example.invalid`] : `prefix-${TOKEN}-suffix`;
    const f = fixture(() => response({ iceServers: [server] }));
    assert.ok(!JSON.stringify(await f.source()).includes(TOKEN), 'returned ICE servers must not contain the API token');
    assert.ok(!JSON.stringify(f.logs).includes(TOKEN), 'logs must not contain the API token');
  });
}
