// The relay (TURN) servers a call uses: lib/huddle-ice-servers.ts.
//
// With no Cloudflare TURN key set, a call gets today's public STUN servers and
// nothing else, so a self-hosted Deft behaves exactly as before. With a key,
// the server asks Cloudflare Realtime for short-lived credentials, shares them
// for 10 minutes, and never hands out or logs the key's API token.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUN_SERVERS,
  TURN_CACHE_MS,
  TURN_CREDENTIAL_TTL_SECONDS,
  TURN_FAILURE_BACKOFF_MS,
  createIceServerSource,
  iceUrlKind,
  logFailure,
  turnFailureMessage,
  turnSettings,
  type TurnFailure,
} from '../src/lib/huddle-ice-servers.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';

afterEach(() => _setPausedStartForTest(false));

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

function source(env: Record<string, string | undefined>, answer: () => Response | Promise<Response> = ok(), start = 1_000_000) {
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
  assert.deepEqual(logs, [turnFailureMessage('request-failed')]);
  assert.ok(!logs.join('\n').includes(TOKEN));
  const timedOut = source(CONFIGURED, () => { throw new DOMException(`timed out ${TOKEN}`, 'TimeoutError'); });
  assert.deepEqual(await timedOut.ice(), DEFAULT_STUN_SERVERS);
  assert.deepEqual(timedOut.logs, [turnFailureMessage('timed-out')]);
});

test('the console gets exactly the same fixed lines, with nothing from the request or the error', () => {
  const written: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { written.push(args); };
  try {
    for (const reason of ['refused', 'no-relay', 'token-echo', 'timed-out', 'request-failed'] as TurnFailure[]) {
      logFailure(reason, reason === 'refused' ? 401 : null);
    }
    logFailure('refused', Number.NaN);
  } finally {
    console.error = original;
  }
  assert.deepEqual(written, [
    [turnFailureMessage('refused', 401)], [turnFailureMessage('no-relay')], [turnFailureMessage('token-echo')],
    [turnFailureMessage('timed-out')], [turnFailureMessage('request-failed')], [turnFailureMessage('refused', Number.NaN)],
  ]);
  assert.match(turnFailureMessage('refused', 401), /answered 401;/);
  assert.match(turnFailureMessage('refused', Number.NaN), /answered <redacted>;/);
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

test('the API address may be changed for tests only: outside production, to this machine; anything else is ignored', () => {
  const CLOUDFLARE = 'https://rtc.live.cloudflare.com/v1';
  assert.equal(turnSettings(CONFIGURED)?.apiUrl, CLOUDFLARE);
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:3480/v1/' })?.apiUrl, 'http://127.0.0.1:3480/v1');
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'http://localhost:3480' })?.apiUrl, 'http://localhost:3480');
  assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: 'https://[::1]:3480/v1' })?.apiUrl, 'https://[::1]:3480/v1');
  // Anywhere else, the token goes only to Cloudflare.
  for (const elsewhere of [
    'https://turn-proxy.example.test/v1', 'http://turn-proxy.example.test/v1', 'http://127.0.0.1.example.test/v1',
    'http://user:pass@127.0.0.1:3480/v1', 'http://127.0.0.1:3480/v1?x=1', 'ftp://127.0.0.1', 'not a url',
  ]) {
    assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_REALTIME_API_URL: elsewhere })?.apiUrl, CLOUDFLARE, elsewhere);
  }
  // In production even a stand-in on this machine is ignored.
  assert.equal(turnSettings({ ...CONFIGURED, NODE_ENV: 'production', CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:3480/v1' })?.apiUrl, CLOUDFLARE);
  assert.equal(turnSettings({ ...CONFIGURED, NODE_ENV: 'test', CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:3480/v1' })?.apiUrl, 'http://127.0.0.1:3480/v1');
  for (const key of ['a/b', '../x', 'key?x=1', 'k'.repeat(129)]) {
    assert.equal(turnSettings({ ...CONFIGURED, CLOUDFLARE_TURN_KEY_ID: key }), null, key);
  }
});

test('in production, a stand-in address is ignored and the token is sent only to Cloudflare', async () => {
  const { ice, calls } = source({ ...CONFIGURED, NODE_ENV: 'production', CLOUDFLARE_REALTIME_API_URL: 'http://127.0.0.1:3480/v1' });
  await ice();
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /^https:\/\/rtc\.live\.cloudflare\.com\/v1\//);
});

test('only addresses a browser accepts are handed out: a malformed one, or a relay without credentials, is dropped', async () => {
  for (const [url, kind] of [
    ['stun:stun.cloudflare.com:3478', 'stun'], ['stun:stun.cloudflare.com', 'stun'], ['stun:[2606:4700::1]:3478', 'stun'],
    ['turn:turn.cloudflare.com:3478?transport=udp', 'turn'], ['turns:turn.cloudflare.com:443?transport=tcp', 'turn'], ['turn:10.1.0.4:3478', 'turn'],
    ['turn:', null], ['stun:', null], ['turn:turn.cloudflare.com:0', null], ['turn:turn.cloudflare.com:65536', null],
    ['turn:turn.cloudflare.com:3478?transport=sctp', null], ['stun:stun.cloudflare.com:3478?transport=udp', null],
    ['turn://turn.cloudflare.com:3478', null], ['turn:turn cloudflare.com', null], ['turn:-bad.example.test', null],
    ['TURN:turn.cloudflare.com:3478', null], ['turn:user@turn.cloudflare.com', null],
    // A bracketed host must be a real IPv6 address.
    ['turn:[2001:db8::1]:3478?transport=udp', 'turn'], ['turn:[::ffff:10.1.0.4]:3478', 'turn'],
    ['turn:[::::]:3478', null], ['turn:[abcd]:3478', null], ['turn:[1.2.3.4]:3478', null], ['stun:[]:3478', null],
  ] as const) {
    assert.equal(iceUrlKind(url), kind, url);
  }
  const answer = {
    iceServers: [
      { urls: ['stun:stun.cloudflare.com:3478', 'turn:'] },
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:99999'], username: 'u', credential: 'c' },
      // A relay entry without credentials beside a good one: its relay addresses go, its STUN address stays.
      { urls: ['turn:other.example.test:3478', 'stun:other.example.test:3478'] },
      { urls: ['turns:other.example.test:5349'], username: '', credential: 'c' },
    ],
  };
  const { ice } = source(CONFIGURED, ok(answer));
  assert.deepEqual(await ice(), [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' },
    { urls: ['stun:other.example.test:3478'] },
  ]);
});

test('an answer that repeats the token is not used: STUN, one log line without the token, then a wait', async () => {
  for (const field of ['urls', 'username', 'credential'] as const) {
    const relay: Record<string, unknown> = { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' };
    relay[field] = field === 'urls' ? [`turn:${TOKEN}.example.test:3478`] : `x${TOKEN}`;
    const { ice, calls, logs, advance } = source(CONFIGURED, ok({ iceServers: [relay] }));
    assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS, field);
    assert.equal(logs.length, 1);
    assert.ok(!logs[0]!.includes(TOKEN));
    advance(TURN_FAILURE_BACKOFF_MS - 1);
    await ice();
    assert.equal(calls.length, 1, 'no new request while backing off');
  }
});

test('a changed token is not served from the old token\'s cache', async () => {
  const env: Record<string, string | undefined> = { ...CONFIGURED };
  const { ice, calls } = source(env);
  await ice();
  env.CLOUDFLARE_TURN_KEY_API_TOKEN = 'turn-token-ci-only-rotated-fedcba9876';
  await ice();
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1]!.init.headers).get('authorization'), 'Bearer turn-token-ci-only-rotated-fedcba9876');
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

test('while paused with a relay key set, it returns STUN without calling out, logging or backing off', async () => {
  const { ice, calls, logs } = source(CONFIGURED);
  _setPausedStartForTest(true);
  assert.deepEqual(await ice(), DEFAULT_STUN_SERVERS);
  assert.equal(calls.length, 0);
  assert.deepEqual(logs, []);

  _setPausedStartForTest(false);
  assert.deepEqual(await ice(), CLOUDFLARE_ANSWER.iceServers);
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, []);
});
