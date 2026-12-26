import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, createConnection } from 'node:net';
import {
  isKnownPushService,
  pinnedPushAgent,
  PushEndpointRefusedError,
  pushAgentFor,
  pushRelayHost,
  resolvePushEndpoint,
  validatePushRelayEnvironment,
} from '../src/lib/push-endpoint.js';
import { publicFetchDeps } from '../src/lib/public-http-fetch.js';

function setHosted(t: test.TestContext, on: boolean) {
  const old = process.env.DEFT_HOSTED;
  if (on) process.env.DEFT_HOSTED = 'true'; else delete process.env.DEFT_HOSTED;
  t.after(() => { if (old === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = old; });
}

function setRelay(t: test.TestContext, host: string | undefined) {
  const old = process.env.PUSH_RELAY_HOST;
  if (host === undefined) delete process.env.PUSH_RELAY_HOST; else process.env.PUSH_RELAY_HOST = host;
  t.after(() => { if (old === undefined) delete process.env.PUSH_RELAY_HOST; else process.env.PUSH_RELAY_HOST = old; });
}

function fakeDns(t: test.TestContext, answers: Record<string, string[]>) {
  const original = publicFetchDeps.lookup;
  publicFetchDeps.lookup = async (hostname) => {
    const found = answers[hostname];
    if (!found) throw new Error('ENOTFOUND');
    return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  t.after(() => { publicFetchDeps.lookup = original; });
}

const refuses = (endpoint: string) => assert.rejects(resolvePushEndpoint(endpoint), PushEndpointRefusedError, endpoint);

test('every mode: only https endpoints on port 443 that resolve to public addresses', async (t) => {
  setHosted(t, false);
  fakeDns(t, {
    'internal.example.test': ['10.1.2.3'],
    'mixed.example.test': ['93.184.216.34', '192.168.1.10'],
    'metadata.example.test': ['169.254.169.254'],
    'push.example.test': ['93.184.216.34'],
  });
  for (const endpoint of [
    'http://push.example.test/send/1',
    'ftp://push.example.test/send/1',
    'not a url',
    'https://user:pw@push.example.test/send/1',
    'https://push.example.test:8443/send/1',
    'https://10.0.0.5/send/1',
    'https://127.0.0.1/send/1',
    'https://[::1]/send/1',
    'https://internal.example.test/send/1',
    'https://mixed.example.test/send/1',
    'https://metadata.example.test/send/1',
    'https://unresolvable.example.test/send/1',
  ]) await refuses(endpoint);
  assert.deepEqual(await resolvePushEndpoint('https://push.example.test/send/1'), [{ address: '93.184.216.34', family: 4 }]);
});

test('hosted: only the known browser push services', async (t) => {
  setHosted(t, true);
  fakeDns(t, {
    'push.example.test': ['93.184.216.34'],
    'fcm.googleapis.com': ['142.250.1.1'],
    'updates.push.services.mozilla.com': ['34.1.1.1'],
    'web.push.apple.com': ['17.1.1.1'],
    'api.push.apple.com': ['17.1.1.2'],
    'wns2-par02p.notify.windows.com': ['20.1.1.1'],
    'notify.windows.com.attacker.test': ['93.184.216.35'],
    'fcm.googleapis.com.attacker.test': ['93.184.216.36'],
  });
  await refuses('https://push.example.test/send/1');
  await refuses('https://notify.windows.com.attacker.test/send/1');
  await refuses('https://fcm.googleapis.com.attacker.test/send/1');
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://api.push.apple.com/3/device/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ]) await resolvePushEndpoint(endpoint);
  assert.equal(isKnownPushService('notify.windows.com'), false, 'the bare suffix is not a host');
  assert.equal(isKnownPushService('FCM.googleapis.com.'), true);
});

test('hosted: a known service that resolves to an internal address is still refused', async (t) => {
  setHosted(t, true);
  fakeDns(t, { 'fcm.googleapis.com': ['10.0.0.1'] });
  await refuses('https://fcm.googleapis.com/fcm/send/abc');
});

const RELAY_DNS = {
  'relay.example.test': ['93.184.216.34'],
  'relay.example.test.': ['93.184.216.34'],
  'fcm.googleapis.com': ['142.250.1.1'],
  'sub.relay.example.test': ['93.184.216.35'],
  'relay.example.test.attacker.test': ['93.184.216.36'],
  'evil-relay.example.test': ['93.184.216.37'],
  'relay-example.test': ['93.184.216.38'],
  'example.test': ['93.184.216.39'],
};

test('hosted: without PUSH_RELAY_HOST the relay is a stranger like any other', async (t) => {
  setHosted(t, true);
  fakeDns(t, RELAY_DNS);
  for (const unset of [undefined, '', '  ']) {
    setRelay(t, unset);
    await refuses('https://relay.example.test/v1/push/k1.abc');
    await resolvePushEndpoint('https://fcm.googleapis.com/fcm/send/abc');
  }
});

test('hosted: PUSH_RELAY_HOST allows exactly that host, beside the known services', async (t) => {
  setHosted(t, true);
  setRelay(t, 'Relay.example.test');
  fakeDns(t, RELAY_DNS);
  await resolvePushEndpoint('https://relay.example.test/v1/push/k1.abc');
  await resolvePushEndpoint('https://RELAY.example.test./v1/push/k1.abc');
  await resolvePushEndpoint('https://fcm.googleapis.com/fcm/send/abc');
  for (const endpoint of [
    'https://sub.relay.example.test/v1/push/k1.abc',
    'https://relay.example.test.attacker.test/v1/push/k1.abc',
    'https://evil-relay.example.test/v1/push/k1.abc',
    'https://relay-example.test/v1/push/k1.abc',
    'https://example.test/v1/push/k1.abc',
    'https://relay.example.test@example.test/v1/push/k1.abc',
    'https://example.test/relay.example.test',
    'https://relay.example.test:8443/v1/push/k1.abc',
    'http://relay.example.test/v1/push/k1.abc',
    'https://r\u0435lay.example.test/v1/push/k1.abc', // a Cyrillic letter
  ]) await refuses(endpoint);
});

test('hosted: on the relay only its push addresses are allowed', async (t) => {
  setHosted(t, true);
  setRelay(t, 'relay.example.test');
  fakeDns(t, RELAY_DNS);
  await resolvePushEndpoint('https://relay.example.test:443/v1/push/k1.abc_-');
  for (const rest of ['', '/', '/v1/devices', '/health', '/v1/push', '/v1/push/', '/v1/pushed/k1.abc', '/V1/push/k1.abc', '//v1/push/k1.abc',
    '/x/v1/push/k1.abc', '/v1/push/../devices', '/v1/push/%2e%2e/devices', '/v1/push/%2e%2e%2fdevices', '/v1/push/%252e%252e/devices', '/v1/push/k1.abc/more', '/v1/push/k1.abc?to=1', '/v1/push/k1.abc?', '/v1/push/?k1.abc', '/v1/push/k1.abc#1']) {
    await refuses(`https://relay.example.test${rest}`);
  }
});

test('hosted: the relay too must resolve to a public address', async (t) => {
  setHosted(t, true);
  setRelay(t, 'relay.example.test');
  fakeDns(t, { 'relay.example.test': ['10.0.0.1'] });
  await refuses('https://relay.example.test/v1/push/k1.abc');
});

test('self-hosted: PUSH_RELAY_HOST changes nothing', async (t) => {
  setHosted(t, false);
  fakeDns(t, RELAY_DNS);
  for (const host of [undefined, 'relay.example.test']) {
    setRelay(t, host);
    await resolvePushEndpoint('https://relay.example.test/v1/push/k1.abc');
    await resolvePushEndpoint('https://example.test/send/1');
    await refuses('https://10.0.0.5/v1/push/k1.abc');
  }
});

test('PUSH_RELAY_HOST that is not a host name stops the start', () => {
  for (const value of ['https://push.example.com', 'push.example.com/', 'push.example.com:443', '*.example.com', '.example.com', 'localhost', '10.0.0.1', 'a b.com', 'push.example.com,evil.com']) {
    assert.throws(() => validatePushRelayEnvironment({ PUSH_RELAY_HOST: value }), /host name only/, value);
    assert.equal(pushRelayHost({ PUSH_RELAY_HOST: value }), null, value);
  }
  for (const value of [undefined, '', 'push.example.com', ' Push.Example.com ']) validatePushRelayEnvironment({ PUSH_RELAY_HOST: value });
  assert.equal(pushRelayHost({ PUSH_RELAY_HOST: ' Push.Example.com ' }), 'push.example.com');
});

test('the send agent connects only to the checked address', async (t) => {
  setHosted(t, false);
  fakeDns(t, { 'push.example.test': ['93.184.216.34'] });
  const agent = await pushAgentFor('https://push.example.test/send/1') as unknown as {
    options: { lookup: (host: string, options: object, callback: (...args: unknown[]) => void) => void };
  };
  const one = await new Promise<unknown[]>((resolve) => agent.options.lookup('push.example.test', {}, (...a) => resolve(a)));
  assert.deepEqual(one, [null, '93.184.216.34', 4]);
  const all = await new Promise<unknown[]>((resolve) => agent.options.lookup('anything.else', { all: true }, (...a) => resolve(a)));
  assert.deepEqual(all, [null, [{ address: '93.184.216.34', family: 4 }]]);
  const v6 = pinnedPushAgent([{ address: '2606:4700::1', family: 6 }]) as unknown as typeof agent;
  const six = await new Promise<unknown[]>((resolve) => v6.options.lookup('x', {}, (...a) => resolve(a)));
  assert.deepEqual(six, [null, '2606:4700::1', 6]);
});

test('the web-push library accepts the pinned agent (it ignores anything that is not an https.Agent)', async () => {
  const webpush = (await import('web-push')).default;
  const keys = webpush.generateVAPIDKeys();
  const agent = pinnedPushAgent([{ address: '93.184.216.34', family: 4 }]);
  const details = webpush.generateRequestDetails(
    { endpoint: 'https://push.example.test/send/1', keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } },
    'x', { agent, vapidDetails: { subject: 'mailto:t@example.test', publicKey: keys.publicKey, privateKey: keys.privateKey } },
  ) as { agent?: unknown };
  assert.equal(details.agent, agent);
});

test('push lookup preserves every validated address without resolving again', async (t) => {
  setHosted(t, false);
  const addresses = [{ address: '2606:4700::1', family: 6 }, { address: '93.184.216.34', family: 4 }];
  let lookups = 0;
  t.mock.method(publicFetchDeps, 'lookup', async () => { lookups += 1; return addresses; });
  const agent = await pushAgentFor('https://push.example.test/send/1');
  const lookup = agent.options.lookup!;
  try {
    const all = await new Promise((resolve, reject) => lookup('push.example.test', { all: true }, (error, result) => error ? reject(error) : resolve(result)));
    assert.deepEqual(all, addresses);
    await new Promise((resolve, reject) => lookup('push.example.test', { all: true }, (error, result) => error ? reject(error) : resolve(result)));
    assert.equal(lookups, 1, 'connection attempts reuse only the checked addresses');
  } finally { agent.destroy(); }
});

test('pinned lookup lets Node fall back from an unreachable address to a reachable address', { timeout: 5000 }, async () => {
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  // Local transport fixture: IPv6 loopback has no listener, IPv4 does.
  const agent = pinnedPushAgent([
    { address: '::1', family: 6 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const socket = createConnection({
    host: 'checked-push.example.test', port: (server.address() as { port: number }).port,
    lookup: agent.options.lookup, autoSelectFamily: true,
  });
  try {
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    assert.equal(socket.remoteAddress, '127.0.0.1');
  } finally {
    socket.destroy(); agent.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
