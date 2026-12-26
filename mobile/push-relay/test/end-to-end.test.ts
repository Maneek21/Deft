import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import webpush from 'web-push';
import { createRelay } from '../src/relay.ts';
import { APNS_TOKEN, config, decrypt, fakeApple, fakeGoogle, FCM_TOKEN } from './helpers.ts';

// The whole way, with the same package and the same calls as the Deft server (apps/api/src/lib/web-push.ts):
// setVapidDetails once, then sendNotification with a TTL and an agent pinned to the checked address.
test('web-push sends as Deft does, and only the phone can read what arrives', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [keyFile, certFile] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=relay.example.test',
    '-addext', 'subjectAltName=DNS:relay.example.test', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  const cert = readFileSync(certFile);

  const apple = await fakeApple(t);
  const google = await fakeGoogle(t);
  let handle: ReturnType<typeof createRelay>['handler'];
  const tls = createServer({ key: readFileSync(keyFile), cert }, (request, response) => handle(request, response));
  await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
  t.after(() => { tls.closeAllConnections(); tls.close(); });
  const origin = `https://relay.example.test:${(tls.address() as AddressInfo).port}`;
  const relay = createRelay(config({ origin }), {
    log: () => {}, origins: { apns: { production: apple.origin, sandbox: apple.origin }, fcm: { messages: google.origin, token: google.origin } },
  });
  handle = relay.handler;
  const plain = await new Promise<string>((resolve) => relay.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`)));
  t.after(() => relay.stop(0));

  const vapidKeys = webpush.generateVAPIDKeys();
  webpush.setVapidDetails('mailto:admin@example.test', vapidKeys.publicKey, vapidKeys.privateKey);
  const agent = () => new Agent({
    ca: cert, keepAlive: false,
    lookup: (_host, options, callback) => {
      if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    },
  });
  // Deft's longest usual payload: a title, up to 100 characters of text, a tag and a link.
  const payload = {
    title: 'Ana in #general', body: 'Can you look at the budget before noon? 🙂 '.padEnd(100, 'é'),
    tag: 'deft-0f8fad5b-d9cb-469f-a165-70867728950e', url: '/chat?space=0f8fad5b&message=7c9e6679-7425-40de-944b-e07fc1f90ae7',
  };

  for (const [platform, token] of [['apns', APNS_TOKEN], ['fcm', FCM_TOKEN]] as const) {
    const ecdh = createECDH('prime256v1');
    const phone = { publicKey: ecdh.generateKeys(), privateKey: ecdh.getPrivateKey(), auth: randomBytes(16) };
    const registered = await fetch(`${plain}/v1/devices`, {
      method: 'POST', body: JSON.stringify({ platform, token, application_server_key: vapidKeys.publicKey }),
    });
    const { endpoint } = await registered.json() as { endpoint: string };
    assert.ok(endpoint.startsWith(`${origin}/v1/push/`));
    const subscription = { endpoint, keys: { p256dh: phone.publicKey.toString('base64url'), auth: phone.auth.toString('base64url') } };
    const sent = await webpush.sendNotification(subscription, JSON.stringify(payload), { TTL: 3600, agent: agent() });
    assert.equal(sent.statusCode, 201);

    const received = platform === 'apns' ? apple.received.at(-1)!.body : google.received.at(-1)!.body;
    const d = platform === 'apns' ? received.d : received.message.data.d;
    assert.ok(!JSON.stringify(received).includes('budget') && !Buffer.from(d, 'base64url').includes('budget'));
    assert.deepEqual(JSON.parse(decrypt(Buffer.from(d, 'base64url'), phone).toString()), payload);

    // What Deft sees when the phone is gone: the status it deletes the subscription on.
    if (platform === 'apns') apple.answers.push({ status: 410, body: { reason: 'Unregistered' } });
    else google.answers.push({ status: 404, body: { error: { details: [{ errorCode: 'UNREGISTERED' }] } } });
    await assert.rejects(webpush.sendNotification(subscription, 'x', { TTL: 60, agent: agent() }), { statusCode: 410 });
  }
});
