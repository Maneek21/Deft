// The relay (TURN) servers a call uses: lib/huddle-ice-servers.ts.
//
// With no Cloudflare TURN key set, a call gets today's public STUN servers and
// nothing else, so a self-hosted Deft behaves exactly as before. With a key,
// the server asks Cloudflare Realtime for short-lived credentials, shares them
// for 10 minutes, and never hands out or logs the key's API token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUN_SERVERS,
  TURN_CACHE_MS,
  TURN_CREDENTIAL_TTL_SECONDS,
  TURN_FAILURE_BACKOFF_MS,
  createIceServerSource,
  turnSettings,
} from '../src/lib/huddle-ice-servers.js';

const TOKEN = 'turn-token-ci-only-0123456789abcdef';
const KEY = 'key_ci_0123';
const CONFIGURED = { CLOUDFLARE_TURN_KEY_ID: KEY, CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN };

const CLOUDFLARE_ANSWER = {
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
        'turns:turn.cloudflare.com:443?transport=tcp',
      ],
      username: 'short-lived-user',
      credential: 'short-lived-secret',
    },
  ],
};

type Call = { url: string; init: RequestInit };

/** A fetch that records each call and answers with `answer` (a Response, a status, or a thrown error). */
function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const ok = (body: unknown = CLOUDFLARE_ANSWER) => () => new Response(JSON.stringify(body), { status: 201, headers: { 'content-type': 'application/json' } });

function source(env: Record<string, string | undefined>, answer = ok(), start = 1_000_000) {
  let clock = start;
  const logs: string[] = [];
  const { fetch, calls } = fakeFetch(answer);
  const ice = createIceServerSource({
    env,
    fetch,
    now: () => clock,
    log: (message) => { logs.push(message); },
  });
  return { ice, calls, logs, advance: (ms: number) => { clock += ms; } };
}

test('unset, a call gets the public STUN servers it uses today and nothing is fetched', async () => {
  assert.deepEqual(DEFAULT_STUN_SERVERS, [{ urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }]);
  for (const env of [{}, { CLOUDFLARE_TURN_KEY_ID: KEY }, { CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN }, { CLOUDFLARE_TURN_KEY_ID: '  ', CLOUDFLARE_TURN_KEY_API_TOKEN: TOKEN }]) {
    const { ice, calls } = source(env);
    assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
    assert.equal(calls.length, 0);
  }
});

test('with a key, it asks Cloudflare for credentials with the token, and hands out servers without the token', async () => {
  const { ice, calls } = source(CONFIGURED);
  const servers = await ice();
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call!.url, `https://rtc.live.cloudflare.com/v1/turn/keys/${KEY}/credentials/generate-ice-servers`);
  assert.equal(call!.init.method, 'POST');
  const headers = new Headers(call!.init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(call!.init.body)), { ttl: TURN_CREDENTIAL_TTL_SECONDS });
  assert.ok(TURN_CREDENTIAL_TTL_SECONDS > TURN_CACHE_MS / 1000, 'every credential handed out outlives the cache');
  assert.ok(call!.init.signal, 'the request has a time limit');
  assert.deepEqual(servers, CLOUDFLARE_ANSWER.iceServers);
  assert.ok(!JSON.stringify(servers).includes(TOKEN));
});

test('credentials are shared for 10 minutes, then fetched again', async () => {
  const { ice, calls, advance } = source(CONFIGURED);
  await ice();
  advance(TURN_CACHE_MS - 1);
  await ice();
  assert.equal(calls.length, 1);
  advance(1);
  await ice();
  assert.equal(calls.length, 2);
});

test('many calls at once make one request', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { ice, calls } = source(CONFIGURED, async () => { await gate; return ok()(); });
  const pending = Promise.all([ice(), ice(), ice()]);
  release();
  const results = await pending;
  assert.equal(calls.length, 1);
  for (const servers of results) assert.deepEqual(servers, CLOUDFLARE_ANSWER.iceServers);
});

test('a refused request falls back to STUN, logs the status without the token, and waits before trying again', async () => {
  const { ice, calls, logs, advance } = source(CONFIGURED, () => new Response(JSON.stringify({ error: `bad token ${TOKEN}` }), { status: 401 }));
  assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /401/);
  assert.ok(!logs.join('\n').includes(TOKEN), 'the log never holds the token');
  advance(TURN_FAILURE_BACKOFF_MS - 1);
  assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
  assert.equal(calls.length, 1, 'no new request while backing off');
  advance(1);
  await ice();
  assert.equal(calls.length, 2);
});

test('a request that throws (a timeout, a network error) falls back to STUN, and its log has no token', async () => {
  const { ice, logs } = source(CONFIGURED, () => { throw new Error(`connect failed for Bearer ${TOKEN}`); });
  assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
  assert.equal(logs.length, 1);
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('only stun, turn and turns addresses are handed out; an answer with no relay falls back to STUN', async () => {
  const mixed = {
    iceServers: [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'javascript:alert(1)', 'https://example.test', 7], username: 'u', credential: 'c' },
      { urls: [] },
      'not an object',
    ],
  };
  const { ice } = source(CONFIGURED, ok(mixed));
  assert.deepEqual(await ice(), [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' },
  ]);

  for (const body of [{}, { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }, { iceServers: [{ urls: ['turn:turn.cloudflare.com:3478'] }] }, 'nonsense']) {
    const { ice: other, logs } = source(CONFIGURED, ok(body));
    assert.deepEqual(await other(), DEFAULT_STUN_SERVERS, `answer ${JSON.stringify(body)}`);
    assert.equal(logs.length, 1);
  }
});

test('the API address may be changed only to https, or to http on this machine (tests); anything else counts as not set', () => {
  assert.equal(turnSettings(CONFIGURED)?.apiUrl, 'https://rtc.live.cloudflare.com/v1');
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:3480/v1/' })?.apiUrl, 'http://127.0.0.1:3480/v1');
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'http://localhost:3480' })?.apiUrl, 'http://localhost:3480');
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'https://turn-proxy.example.test/v1' })?.apiUrl, 'https://turn-proxy.example.test/v1');
  for (const bad of ['http://turn-proxy.example.test/v1', 'ftp://127.0.0.1', 'not a url']) {
    assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: bad }), null, bad);
  }
  for (const key of ['a/b', '../x', 'key?x=1', 'k'.repeat(129)]) {
    assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_TURN_KEY_ID: key }), null, key);
  }
});

test('a changed key is not served from the old key\'s cache', async () => {
  const env: Record<string, string | undefined> = { ...CONFIGURED };
  const { ice, calls } = source(env);
  await ice();
  env.CLOUDFLARE_TURN_KEY_ID = 'key_ci_other';
  await ice();
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.url, /key_ci_other/);
  delete env.CLOUDFLARE_TURN_KEY_ID;
  assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
});
