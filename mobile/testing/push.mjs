// The real push relay (mobile/push-relay) as a phone and a Deft server reach it: over https, on port 443, under a
// made-up name. Behind it stand-ins for Apple and Google take what the relay sends them. Test use only.
import { createServer as createHttp } from 'node:http';
import { createServer as createHttp2 } from 'node:http2';
import { createServer as createHttps } from 'node:https';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { readConfig } from '../push-relay/src/config.ts';
import { createRelay } from '../push-relay/src/relay.ts';

const TOPIC = 'ing.deft.app';
const apple = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (key) => key.export({ type: 'pkcs8', format: 'pem' });
const text = (stream) => new Promise((resolve, reject) => {
  const parts = [];
  stream.on('data', (part) => parts.push(part));
  stream.on('end', () => resolve(Buffer.concat(parts).toString()));
  stream.on('error', reject);
});
const listenOnce = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
});
/** On a machine that has only just started, something else can still hold a port for a moment. */
async function listen(server, port, host) {
  for (let tries = 1; ; tries += 1) {
    try { return await listenOnce(server, port, host); } catch (error) {
      if (error.code !== 'EADDRINUSE' || tries === 40) throw error;
      if (tries === 1) console.log(`port ${port} is taken: ${spawnSync('sudo', ['lsof', '-nP', `-iTCP:${port}`]).stdout}`);
      await new Promise((done) => { setTimeout(done, 1000); });
    }
  }
}
const signed = (token, key, options) => {
  const [head, claims, signature] = String(token).split('.');
  return Boolean(signature) && verify('sha256', Buffer.from(`${head}.${claims}`), { key, ...options }, Buffer.from(signature, 'base64url'));
};

/**
 * @param host     the relay's made-up name
 * @param tls      folder with key.pem and cert.pem for it, and other-key.pem and other-cert.pem that nobody trusts
 * @param received called with { platform, token, body } for every message Apple or Google took
 * @param device   called with the fields a phone registered
 * @param log      called with the relay's own log entries
 */
export async function startPush({ host, tls, received, device, log }) {
  let gone = 0; // How many of the next messages are for a device that is no longer there.
  const isGone = () => gone > 0 && gone-- > 0;

  // Apple: HTTP/2, one request for each message, signed with the relay's key.
  const apns = createHttp2();
  apns.on('stream', async (stream, headers) => {
    const answer = (status, body) => { stream.respond({ ':status': status }); stream.end(body ? JSON.stringify(body) : ''); };
    try {
      const body = await text(stream);
      const token = /^\/3\/device\/([0-9a-f]{64,200})$/.exec(headers[':path'])?.[1];
      if (!signed(headers.authorization?.replace(/^bearer /, ''), apple.publicKey, { dsaEncoding: 'ieee-p1363' })) return answer(403, { reason: 'InvalidProviderToken' });
      if (headers['apns-topic'] !== TOPIC) return answer(400, { reason: 'BadTopic' });
      if (!token) return answer(400, { reason: 'BadDeviceToken' });
      if (isGone()) return answer(410, { reason: 'Unregistered', timestamp: Date.now() });
      answer(200);
      received({ platform: 'apns', token, body });
    } catch (error) { console.error('[apple]', error); stream.destroy(); }
  });

  // Google: an access token for the relay's signed request, then one request for each message.
  const access = randomBytes(16).toString('hex');
  const fcm = createHttp(async (request, response) => {
    const answer = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    try {
      const body = await text(request);
      if (request.url === '/token') {
        const good = signed(new URLSearchParams(body).get('assertion'), google.publicKey);
        return good ? answer(200, { access_token: access, expires_in: 3600 }) : answer(400, { error: 'invalid_grant' });
      }
      if (request.url !== '/v1/projects/deft-phone-test/messages:send') return answer(404, { error: { status: 'NOT_FOUND' } });
      if (request.headers.authorization !== `Bearer ${access}`) return answer(401, { error: { status: 'UNAUTHENTICATED' } });
      const { message } = JSON.parse(body);
      if (isGone()) {
        return answer(404, { error: { status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } });
      }
      answer(200, { name: 'projects/deft-phone-test/messages/1' });
      received({ platform: 'fcm', token: message.token, body: message.data });
    } catch (error) { console.error('[google]', error); response.destroy(); }
  });

  const [applePort, googlePort] = [await listen(apns, 0, '127.0.0.1'), await listen(fcm, 0, '127.0.0.1')];
  const origins = {
    apns: { production: `http://127.0.0.1:${applePort}`, sandbox: `http://127.0.0.1:${applePort}` },
    fcm: { messages: `http://127.0.0.1:${googlePort}`, token: `http://127.0.0.1:${googlePort}` },
  };
  // The settings an operator would give it, with keys made just now.
  const config = readConfig({
    RELAY_PUBLIC_URL: `https://${host}`,
    RELAY_SEAL_KEYS: `test:${randomBytes(32).toString('base64')}`,
    APNS_KEY_ID: 'TESTKEY001', APNS_TEAM_ID: 'TESTTEAM01', APNS_TOPIC: TOPIC, APNS_PRIVATE_KEY: pem(apple.privateKey),
    FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'deft-phone-test', client_email: 'relay@deft-phone.test', private_key: pem(google.privateKey) }),
  });
  const relay = createRelay(config, { origins, log });

  const certificate = (name) => ({ key: readFileSync(`${tls}/${name}key.pem`), cert: readFileSync(`${tls}/${name}cert.pem`) });
  // macOS lets an ordinary user have port 443 only on every address at once. Elsewhere it is the relay's own address,
  // and the one a phone's connection arrives at: the machine itself may use the port on another.
  const hosts = process.platform === 'darwin' ? [undefined] : ['127.0.0.1', (await lookup(host)).address];
  for (const address of hosts) {
    await listen(createHttps(certificate(''), (request, response) => {
      if (request.url === '/v1/devices') void text(request).then((body) => device(JSON.parse(body))).catch(() => {});
      relay.handler(request, response);
    }), 443, address);
  }
  // A server whose certificate no phone trusts.
  await listen(createHttps(certificate('other-'), (_request, response) => response.end('nobody should read this')), 4443);

  return { nextIsGone: () => { gone += 1; } };
}
