import assert from 'node:assert/strict';
import { createHmac, randomBytes, verify } from 'node:crypto';
import { connect } from 'node:net';
import test from 'node:test';
import {
  APNS_TOKEN, b64, decrypt, FCM_TOKEN, fakeApple, fakeGoogle, googleKeys, ORIGIN, serverKey, start, vapid,
} from './helpers.ts';

// RFC 8291, section 5 and appendix A.
const RFC = {
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  privateKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  publicKey: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  plain: 'When I grow up, I want to be a watermelon',
};
const bytes = (value: string) => Buffer.from(value, 'base64url');

test('the RFC 8291 example reaches both providers byte for byte', async (t) => {
  const f = await start(t);
  const key = serverKey();
  for (const platform of ['apns', 'fcm'] as const) {
    const reply = await f.push(await f.endpoint(key, platform), vapid(key), bytes(RFC.body));
    assert.equal(reply.status, 201);
  }
  assert.equal(f.apple.received[0]!.body.d, RFC.body);
  assert.equal(f.google.received[0]!.body.message.data.d, RFC.body);
  const device = { privateKey: bytes(RFC.privateKey), publicKey: bytes(RFC.publicKey), auth: bytes(RFC.auth) };
  assert.equal(decrypt(bytes(f.apple.received[0]!.body.d), device).toString(), RFC.plain);
});

test('Apple gets the contract\'s message, on the device\'s path, signed with the token key', async (t) => {
  const f = await start(t);
  const key = serverKey();
  await f.push(await f.endpoint(key), vapid(key), Buffer.from('x'), { ttl: '300' });
  const [got] = f.apple.received;
  assert.equal(got!.path, `/3/device/${APNS_TOKEN}`);
  assert.deepEqual(got!.body, {
    aps: { alert: { title: 'Deft', body: 'Open Deft to review.' }, 'mutable-content': 1, sound: 'default' }, d: b64('x'),
  });
  assert.equal(got!.headers['apns-topic'], 'ing.deft.app');
  assert.equal(got!.headers['apns-push-type'], 'alert');
  assert.equal(got!.headers['apns-priority'], '10');
  assert.ok(Math.abs(Number(got!.headers['apns-expiration']) - Date.now() / 1000 - 300) < 5);
  const [head, claims] = String(got!.headers.authorization).slice(7).split('.').map((part) => Buffer.from(part, 'base64url').toString());
  assert.deepEqual(JSON.parse(head!), { alg: 'ES256', kid: 'KEYID12345' });
  assert.equal(JSON.parse(claims!).iss, 'TEAMID1234');
  // The token and the connection are used again.
  await f.push(await f.endpoint(key), vapid(key));
  assert.equal(f.apple.received[1]!.headers.authorization, got!.headers.authorization);
  assert.equal(f.apple.sessions.size, 1);
});

test('a sandbox device goes to Apple\'s sandbox and no other device does', async (t) => {
  const production = await fakeApple(t);
  const sandbox = await fakeApple(t);
  const google = await fakeGoogle(t);
  const f = await start(t, {}, { origins: { apns: { production: production.origin, sandbox: sandbox.origin }, fcm: { messages: google.origin, token: google.origin } } });
  const key = serverKey();
  await f.push(await f.endpoint(key, 'apns', { sandbox: true }), vapid(key));
  assert.deepEqual([production.received.length, sandbox.received.length], [0, 1]);
  await f.push(await f.endpoint(key, 'apns', { sandbox: false }), vapid(key));
  assert.deepEqual([production.received.length, sandbox.received.length], [1, 1]);
});

test('Google gets a high-priority data message, with one access token for many messages', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key, 'fcm');
  await Promise.all([1, 2, 3].map(() => f.push(path, vapid(key))));
  assert.equal(f.google.assertions.length, 1);
  const [got] = f.google.received;
  assert.equal(got!.path, '/v1/projects/deft-test/messages:send');
  assert.equal(got!.headers.authorization, 'Bearer google-access-1');
  assert.deepEqual(got!.body, { message: { token: FCM_TOKEN, data: { d: b64('encrypted') }, android: { priority: 'HIGH', ttl: '3600s' } } });
  const [head, claims, signature] = f.google.assertions[0]!.split('.');
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), googleKeys.publicKey, Buffer.from(signature!, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(claims!, 'base64url').toString()).aud, 'https://oauth2.googleapis.com/token');
  // A token Google no longer takes is replaced once.
  f.google.answers.push({ status: 401, body: { error: { status: 'UNAUTHENTICATED' } } });
  assert.equal((await f.push(path, vapid(key))).status, 201);
  assert.equal(f.google.received.at(-1)!.headers.authorization, 'Bearer google-access-2');
});

test('VAPID: only the server whose key the device was made for may send', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const other = serverKey();
  const path = await f.endpoint(key);
  const nowS = Math.floor(Date.now() / 1000);
  const good = vapid(key);
  const [t1, k1] = good.replace('vapid t=', '').split(', k=') as [string, string];
  const parts = t1.split('.');
  const flipped = Buffer.from(parts[2]!, 'base64url');
  flipped[5]! ^= 1;
  const hmacHead = b64(JSON.stringify({ alg: 'HS256' }));
  const hmac = b64(createHmac('sha256', bytes(key.publicKey)).update(`${hmacHead}.${parts[1]}`).digest());
  const cases: Array<[string, string | null, number, string]> = [
    ['missing', null, 401, 'VAPID_MISSING'],
    ['another scheme', `Bearer ${t1}`, 401, 'VAPID_MALFORMED'],
    ['no parameters', 'vapid', 401, 'VAPID_MALFORMED'],
    ['only spaces before a word', `vapid ${' '.repeat(12_000)}t`, 401, 'VAPID_MALFORMED'],
    ['no key', `vapid t=${t1}`, 401, 'VAPID_MALFORMED'],
    ['two tokens', `vapid t=${t1}, t=${t1}, k=${k1}`, 401, 'VAPID_MALFORMED'],
    ['not a token', `vapid t=abc, k=${k1}`, 401, 'VAPID_MALFORMED'],
    ['expired', vapid(key, { claims: { exp: nowS - 1 } }), 403, 'VAPID_EXPIRED'],
    ['no expiry', vapid(key, { claims: { exp: undefined } }), 403, 'VAPID_EXPIRED'],
    ['text expiry', vapid(key, { claims: { exp: String(nowS + 60) } }), 403, 'VAPID_EXPIRED'],
    ['too far ahead', vapid(key, { claims: { exp: nowS + 86_400 + 60 } }), 403, 'VAPID_EXPIRY_TOO_FAR'],
    ['wrong audience', vapid(key, { claims: { aud: 'https://fcm.googleapis.com' } }), 403, 'VAPID_AUDIENCE'],
    ['audience with a path', vapid(key, { claims: { aud: `${ORIGIN}/` } }), 403, 'VAPID_AUDIENCE'],
    ['audience list', vapid(key, { claims: { aud: [ORIGIN] } }), 403, 'VAPID_AUDIENCE'],
    ['another server', vapid(other), 403, 'VAPID_KEY'],
    ['the right key named, signed by another', vapid(key, { signWith: other.privateKey }), 403, 'VAPID_SIGNATURE'],
    ['no algorithm', vapid(key, { header: { alg: 'none' } }), 403, 'VAPID_ALGORITHM'],
    ['HMAC with the public key', `vapid t=${hmacHead}.${parts[1]}.${hmac}, k=${k1}`, 403, 'VAPID_ALGORITHM'],
    ['broken signature', `vapid t=${parts[0]}.${parts[1]}.${b64(flipped)}, k=${k1}`, 403, 'VAPID_SIGNATURE'],
    ['cut signature', `vapid t=${parts[0]}.${parts[1]}.${b64(flipped.subarray(0, 40))}, k=${k1}`, 403, 'VAPID_SIGNATURE'],
    ['changed claims', `vapid t=${parts[0]}.${b64(JSON.stringify({ aud: ORIGIN, exp: nowS + 50 }))}.${parts[2]}, k=${k1}`, 403, 'VAPID_SIGNATURE'],
  ];
  for (const [name, header, status, code] of cases) {
    const reply = await f.push(path, header);
    assert.deepEqual([reply.status, reply.body.code], [status, code], name);
  }
  assert.equal(f.apple.received.length, 0, 'nothing reached Apple');
  assert.equal((await f.push(path, good)).status, 201);
  assert.equal((await f.push(path, vapid(key, { claims: { exp: nowS + 86_390 } }))).status, 201);
});

test('an altered endpoint is refused, whichever part was changed', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key);
  const [id, sealed] = path.slice('/v1/push/'.length).split('.') as [string, string];
  const raw = bytes(sealed);
  const changed = [0, 12, 40, raw.length - 1].map((at) => { const copy = Buffer.from(raw); copy[at]! ^= 1; return `${id}.${b64(copy)}`; });
  for (const value of [...changed, `${id}.${b64(raw.subarray(0, -1))}`, `${id}.${sealed}A`, `${id}.${sealed}=`, `k2.${sealed}`, sealed, `${id}.`, id, '..%2F..', `${id}.${sealed}/x`]) {
    const reply = await f.push(`/v1/push/${value}`, vapid(key));
    assert.deepEqual([reply.status, reply.body.code], [400, 'BAD_ENDPOINT'], value);
  }
  assert.equal(f.apple.received.length, 0);
});

test('sealing keys: an older key still opens, new endpoints use the current one, an unknown key is refused', async (t) => {
  const key = serverKey();
  const old = { id: 'old', key: randomBytes(32) };
  const current = { id: 'new', key: randomBytes(32) };
  const before = await start(t, { sealKeys: [old] });
  const path = await before.endpoint(key);
  const rotated = await start(t, { sealKeys: [current, old] });
  assert.equal((await rotated.push(path, vapid(key))).status, 201);
  assert.match(await rotated.endpoint(key), /^\/v1\/push\/new\./);
  const retired = await start(t, { sealKeys: [current] });
  const reply = await retired.push(path, vapid(key));
  assert.deepEqual([reply.status, reply.body.code], [400, 'BAD_ENDPOINT'], 'not 410: a settings mistake must not remove devices');
  const sameName = await start(t, { sealKeys: [{ id: 'old', key: randomBytes(32) }] });
  assert.equal((await sameName.push(path, vapid(key))).status, 400);
});

test('registration takes only the exact shapes', async (t) => {
  const f = await start(t);
  const good = { platform: 'apns', token: APNS_TOKEN, application_server_key: serverKey().publicKey };
  const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]);
  for (const bad of [
    'not json', '[]', 'null', {}, { ...good, platform: 'web' }, { ...good, platform: 'constructor' },
    { ...good, token: `${APNS_TOKEN}/../../x` }, { ...good, token: '../3/device/x' }, { ...good, token: `${APNS_TOKEN}\r\nhost: x` },
    { ...good, token: 'zz'.repeat(32) }, { ...good, token: 'ab' }, { ...good, token: [APNS_TOKEN] }, { ...good, token: 'a'.repeat(202) },
    { ...good, platform: 'fcm', token: 'https://attacker.example.test/abcdefghijklmnop' }, { ...good, platform: 'fcm', token: `${FCM_TOKEN}?x=1` },
    { ...good, platform: 'fcm', token: 'a'.repeat(1025) }, { ...good, sandbox: 'true' },
    { ...good, application_server_key: undefined }, { ...good, application_server_key: 'abc' },
    { ...good, application_server_key: `${good.application_server_key}=` }, { ...good, application_server_key: b64(offCurve) },
  ]) {
    const reply = await f.register(bad);
    assert.deepEqual([reply.status, reply.body.code], [400, 'BAD_DEVICE'], JSON.stringify(bad));
  }
  const reply = await f.register({ ...good, host: 'attacker.example.test' }, { host: 'attacker.example.test', 'x-forwarded-host': 'attacker.example.test' });
  assert.equal(reply.status, 201);
  assert.ok(reply.body.endpoint.startsWith(`${ORIGIN}/v1/push/k1.`), 'the endpoint comes from the setting, never from the request');
  assert.ok(reply.body.endpoint.length < 4096);
  assert.ok(!reply.body.endpoint.includes(APNS_TOKEN));
});

test('Apple\'s refusals become the contract\'s answers', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key);
  const cases: Array<[number, string, number, string | null]> = [
    [410, 'Unregistered', 410, null], [400, 'BadDeviceToken', 410, null],
    // The relay's own mistakes never remove a device.
    [400, 'DeviceTokenNotForTopic', 502, null], [400, 'BadTopic', 502, null], [403, 'InvalidProviderToken', 502, null], [404, 'BadPath', 502, null],
    [413, 'PayloadTooLarge', 413, null], [429, 'TooManyRequests', 429, '60'], [429, 'TooManyProviderTokenUpdates', 502, null],
    [500, 'InternalServerError', 503, null], [503, 'ServiceUnavailable', 503, null],
  ];
  for (const [status, reason, expected, retry] of cases) {
    f.apple.answers.push({ status, body: { reason } });
    const reply = await f.push(path, vapid(key));
    assert.equal(reply.status, expected, reason);
    assert.equal(reply.headers.get('retry-after'), retry, reason);
    assert.equal(f.log.at(-1)!.reason, reason);
  }
  f.apple.answers.push({ status: 429, body: { reason: 'TooManyRequests' }, headers: { 'retry-after': '7' } });
  assert.equal((await f.push(path, vapid(key))).headers.get('retry-after'), '7');
});

test('Google\'s refusals become the contract\'s answers', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key, 'fcm');
  const fcmError = (errorCode: string) => [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }];
  const violation = (field: string) => [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field }] }];
  const cases: Array<[number, unknown[], number]> = [
    [404, fcmError('UNREGISTERED'), 410], [404, [], 502], [400, violation('message.token'), 410], [400, violation('message.android.ttl'), 502],
    [403, fcmError('SENDER_ID_MISMATCH'), 502], [429, fcmError('QUOTA_EXCEEDED'), 429], [500, fcmError('INTERNAL'), 503], [503, fcmError('UNAVAILABLE'), 503],
  ];
  for (const [status, details, expected] of cases) {
    f.google.answers.push({ status, body: { error: { status: 'SOME_STATUS', details } }, headers: status === 429 ? { 'retry-after': '99999' } : {} });
    const reply = await f.push(path, vapid(key));
    assert.equal(reply.status, expected, JSON.stringify([status, details]));
    assert.equal(reply.headers.get('retry-after'), status === 429 ? '3600' : null);
  }
});

test('a provider that is silent or gone answers 503, and the next message works', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const apns = await f.endpoint(key);
  const fcm = await f.endpoint(key, 'fcm');
  f.apple.answers.push({ status: 200, hang: true });
  assert.equal((await f.push(apns, vapid(key))).status, 503);
  assert.equal(f.log.at(-1)!.reason, 'TIMEOUT');
  assert.equal((await f.push(apns, vapid(key))).status, 201, 'on a new connection');
  for (const session of f.apple.sessions) session.goaway();
  assert.equal((await f.push(apns, vapid(key))).status, 201, 'after Apple ended the connection');
  f.google.answers.push({ status: 200, hang: true });
  assert.equal((await f.push(fcm, vapid(key))).status, 503);
  assert.equal((await f.push(fcm, vapid(key))).status, 201);

  const dead = 'http://127.0.0.1:1';
  const down = await start(t, { sealKeys: f.settings.sealKeys }, { origins: { apns: { production: dead, sandbox: dead }, fcm: { messages: dead, token: dead } } });
  assert.equal((await down.push(apns, vapid(key))).status, 503);
  assert.equal((await down.push(fcm, vapid(key))).status, 503);
});

test('Google refusing the service account is 502, Google being down is 503', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key, 'fcm');
  f.google.tokenAnswers.push({ status: 400, body: { error: 'invalid_grant' } }, { status: 503 });
  assert.equal((await f.push(path, vapid(key))).status, 502);
  assert.equal((await f.push(path, vapid(key))).status, 503);
  assert.equal((await f.push(path, vapid(key))).status, 201);
});

test('a redirect from Google is not followed', async (t) => {
  const elsewhere = await fakeGoogle(t);
  const f = await start(t);
  const key = serverKey();
  f.google.answers.push({ status: 307, headers: { location: `${elsewhere.origin}/v1/projects/x/messages:send` } });
  assert.equal((await f.push(await f.endpoint(key, 'fcm'), vapid(key))).status, 503);
  assert.equal(elsewhere.received.length, 0);
});

test('an Apple token that Apple calls expired is made again once', async (t) => {
  let now = Date.now();
  const f = await start(t, {}, { now: () => now });
  const key = serverKey();
  const path = await f.endpoint(key);
  await f.push(path, vapid(key));
  now += 25 * 60_000;
  f.apple.answers.push({ status: 403, body: { reason: 'ExpiredProviderToken' } });
  assert.equal((await f.push(path, vapid(key))).status, 201);
  assert.notEqual(f.apple.received[2]!.headers.authorization, f.apple.received[0]!.headers.authorization);
  // Apple forbids a new token more often than every 20 minutes.
  f.apple.answers.push({ status: 403, body: { reason: 'ExpiredProviderToken' } });
  assert.equal((await f.push(path, vapid(key))).status, 502);
});

test('two messages whose Apple token expired at the same moment both arrive, with one new token', async (t) => {
  let now = Date.now();
  const f = await start(t, {}, { now: () => now });
  const key = serverKey();
  const path = await f.endpoint(key);
  await f.push(path, vapid(key));
  const old = f.apple.received[0]!.headers.authorization;
  now += 25 * 60_000;
  // Both are with Apple before either has its answer; the second answer comes when the token is already new.
  let release!: () => void;
  const expired = { status: 403, body: { reason: 'ExpiredProviderToken' } };
  f.apple.answers.push(expired, { ...expired, after: new Promise<void>((resolve) => { release = resolve; }) });
  const second = [f.push(path, vapid(key)), f.push(path, vapid(key))];
  assert.equal((await Promise.race(second)).status, 201);
  release();
  assert.deepEqual((await Promise.all(second)).map((reply) => reply.status), [201, 201]);
  const used = f.apple.received.slice(1).map((got) => got.headers.authorization);
  assert.deepEqual(used.slice(0, 2), [old, old]);
  assert.equal(used.length, 4);
  assert.notEqual(used[2], old);
  assert.equal(used[3], used[2], 'the second message uses the token the first one made');
});

test('2,800 bytes pass and stay within the providers\' 4,096; one more does not, before anything else is looked at', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key);
  assert.equal((await f.push(path, vapid(key), randomBytes(2800))).status, 201);
  assert.ok(Buffer.byteLength(JSON.stringify(f.apple.received[0]!.body)) <= 4096);
  assert.equal((await f.push(path, vapid(key), randomBytes(2801))).status, 413);
  assert.equal((await f.push('/v1/push/nonsense', null, randomBytes(2801))).status, 413);
  assert.equal((await f.register('x'.repeat(5000))).status, 413);
  // No length given: counted while it arrives.
  const chunked = await fetch(`${f.base}${path}`, {
    method: 'POST', duplex: 'half', headers: { authorization: vapid(key), ttl: '1', 'content-encoding': 'aes128gcm' },
    body: new ReadableStream({ start(c) { for (let i = 0; i < 4; i += 1) c.enqueue(new Uint8Array(1000)); c.close(); } }),
  } as RequestInit);
  assert.equal(chunked.status, 413);
  assert.equal(f.apple.received.length, 1);
});

test('malformed messages, methods and paths', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key);
  assert.equal((await f.push(path, vapid(key), Buffer.alloc(0))).status, 400);
  assert.equal((await f.push(path, vapid(key), undefined, { 'content-encoding': 'aesgcm' })).status, 400);
  assert.equal((await f.push(path, vapid(key), undefined, { ttl: '-1' })).status, 400);
  assert.equal((await f.request(path, { method: 'GET' })).status, 405);
  assert.equal((await f.request('/v1/devices', { method: 'DELETE' })).status, 405);
  assert.equal((await f.request('/v1/push/', { method: 'POST' })).status, 404);
  assert.equal((await f.request('/', { method: 'GET' })).status, 404);
  assert.equal(f.apple.received.length, 0);
  assert.equal((await f.push(path, vapid(key), undefined, { ttl: '0' })).status, 201);
  assert.equal(f.apple.received[0]!.headers['apns-expiration'], '0');
});

test('a provider that is not set refuses its devices clearly; the other one works', async (t) => {
  const key = serverKey();
  for (const [off, on] of [['apns', 'fcm'], ['fcm', 'apns']] as const) {
    const both = await start(t);
    const f = await start(t, { [off]: null, sealKeys: both.settings.sealKeys });
    const refused = await f.register({ platform: off, token: off === 'apns' ? APNS_TOKEN : FCM_TOKEN, application_server_key: key.publicKey });
    assert.deepEqual([refused.status, refused.body.code], [503, 'PLATFORM_NOT_CONFIGURED']);
    const earlier = await f.push(await both.endpoint(key, off), vapid(key));
    assert.deepEqual([earlier.status, earlier.body.code], [503, 'PLATFORM_NOT_CONFIGURED'], 'not 410: the device is not gone');
    assert.equal((await f.push(await f.endpoint(key, on), vapid(key))).status, 201);
    const health = await f.request('/health', { method: 'GET' });
    assert.deepEqual(health.body, { status: 'ok', apns: on === 'apns', fcm: on === 'fcm' });
  }
});

test('limits: per address for devices and pushes, per device for pushes', async (t) => {
  let now = Date.now();
  const limit = (max: number) => ({ max, windowMs: 60_000 });
  const f = await start(t, { trustedProxies: 1, limits: { devicesPerAddress: limit(3), pushesPerAddress: limit(8), pushesPerEndpoint: limit(2) } }, { now: () => now });
  const key = serverKey();
  const body = { platform: 'apns', token: APNS_TOKEN, application_server_key: key.publicKey };
  const from = (address: string) => ({ 'x-forwarded-for': address });
  const paths: string[] = [];
  for (let i = 0; i < 3; i += 1) paths.push(new URL((await f.register(body, from('203.0.113.5'))).body.endpoint).pathname);
  const over = await f.register(body, from('198.51.100.1, 203.0.113.5'));
  assert.deepEqual([over.status, over.headers.get('retry-after')], [429, '60'], 'an address the caller made up does not help');
  assert.equal((await f.register(body, from('203.0.113.6'))).status, 201);

  // A sender that cannot prove itself does not use up the device's allowance.
  for (let i = 0; i < 3; i += 1) assert.equal((await f.push(paths[0]!, null, undefined, from('192.0.2.9'))).status, 401);
  // One device sealed several times is still one device.
  assert.equal((await f.push(paths[0]!, vapid(key), undefined, from('192.0.2.1'))).status, 201);
  assert.equal((await f.push(paths[1]!, vapid(key), undefined, from('192.0.2.1'))).status, 201);
  const third = await f.push(paths[2]!, vapid(key), undefined, from('192.0.2.2'));
  assert.deepEqual([third.status, third.body.code], [429, 'RATE_LIMITED']);
  now += 60_001;
  assert.equal((await f.push(paths[2]!, vapid(key), undefined, from('192.0.2.2'))).status, 201);
  const statuses = [];
  for (let i = 0; i < 9; i += 1) statuses.push((await f.push('/v1/push/x', null, undefined, from('192.0.2.3'))).status);
  assert.deepEqual(statuses, [...Array(8).fill(400), 429]);
});

test('a slow sender is cut off', async (t) => {
  const f = await start(t, {}, { bodyTimeoutMs: 200 });
  const { port } = new URL(f.base);
  const answer = await new Promise<string>((resolve) => {
    let text = '';
    const socket = connect(Number(port), '127.0.0.1', () => socket.write('POST /v1/devices HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{'));
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => resolve(text));
  });
  assert.match(answer, /^HTTP\/1\.1 408 /);
});

test('stopping lets a message under way finish and takes no new ones', async (t) => {
  const f = await start(t);
  const key = serverKey();
  const path = await f.endpoint(key);
  f.apple.answers.push({ status: 200, hang: true });
  const pending = f.push(path, vapid(key));
  while (f.apple.received.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const started = Date.now();
  const stopped = f.relay.stop(5000);
  assert.equal((await pending).status, 503, 'the message got its answer');
  await stopped;
  assert.ok(Date.now() - started < 2000, 'stopping does not wait for idle connections');
  await assert.rejects(fetch(`${f.base}/health`));
});

test('stopping does not wait longer than the grace time for a message still under way', async (t) => {
  const f = await start(t, {}, { providerTimeoutMs: 1500 });
  const key = serverKey();
  const path = await f.endpoint(key);
  f.apple.answers.push({ status: 200, hang: true });
  const cut = assert.rejects(f.push(path, vapid(key)), 'its connection is closed');
  while (f.apple.received.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const started = Date.now();
  await f.relay.stop(150);
  const took = Date.now() - started;
  assert.ok(took >= 140 && took < 1000, `stopped after ${took} ms`);
  await cut;
  await assert.rejects(fetch(`${f.base}/health`));
});

test('nothing secret is logged', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { lines.push(line); });
  t.mock.method(console, 'error', (line: string) => { lines.push(line); });
  const f = await start(t, {}, { log: undefined });
  const key = serverKey();
  const secrets = [APNS_TOKEN, FCM_TOKEN, key.publicKey, RFC.body, 'KEYID12345', 'google-access', '127.0.0.1', 'example.test', '203.0.113.77'];
  for (const platform of ['apns', 'fcm'] as const) {
    const path = await f.endpoint(key, platform);
    secrets.push(path.split('.')[1]!);
    for (const answer of [{ status: 200 }, { status: 410, body: { reason: `Bad ${APNS_TOKEN}` } }, { status: 500, body: { reason: APNS_TOKEN, error: { status: FCM_TOKEN } } }, { status: 200, hang: true }]) {
      f[platform === 'apns' ? 'apple' : 'google'].answers.push(answer);
      const authorization = vapid(key);
      secrets.push(authorization.slice(8, 60), authorization.split('.')[2]!.slice(0, 40));
      await f.push(path, authorization, bytes(RFC.body), { 'x-forwarded-for': '203.0.113.77' });
    }
    await f.push(path, null);
    await f.push(`${path}x`, vapid(key));
  }
  await f.register({ platform: 'apns', token: `${APNS_TOKEN}!`, application_server_key: key.publicKey });
  await f.request(`/${APNS_TOKEN}`, { method: 'GET' });
  assert.ok(lines.length >= 14);
  for (const secret of secrets) assert.ok(!lines.join('\n').includes(secret), `the log holds ${secret.slice(0, 12)}…`);
  for (const line of lines) {
    const allowed = new Set(['time', 'route', 'status', 'code', 'platform', 'reason', 'ms']);
    assert.deepEqual(Object.keys(JSON.parse(line)).filter((name) => !allowed.has(name)), []);
  }
});
