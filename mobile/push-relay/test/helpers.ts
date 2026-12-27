import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { createServer as createHttp, type Server } from 'node:http';
import { createServer as createHttp2, type Http2Server, type ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { RelayConfig } from '../src/config.ts';
import { createRelay, type LogEntry, type RelayOptions } from '../src/relay.ts';

export const ORIGIN = 'https://relay.example.test';
export const APNS_TOKEN = 'ab'.repeat(32);
export const FCM_TOKEN = `cXr4-example_id:APA91b${'Zz9_-'.repeat(26)}`;
export const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');

export const appleKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const googleKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

export type ServerKey = { publicKey: string; privateKey: KeyObject };
export function serverKey(): ServerKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { publicKey: b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')])), privateKey };
}

export function vapid(key: ServerKey, change: { claims?: object; header?: object; k?: string; signWith?: KeyObject } = {}): string {
  const claims = { aud: ORIGIN, exp: Math.floor(Date.now() / 1000) + 3600, sub: 'mailto:test@example.test', ...change.claims };
  const unsigned = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256', ...change.header }))}.${b64(JSON.stringify(claims))}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: change.signWith ?? key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64(signature)}, k=${change.k ?? key.publicKey}`;
}

export const listen = (server: Server | Http2Server) => new Promise<string>((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
});

export type Received = { path: string; headers: Record<string, unknown>; body: Record<string, any> };
export type FakeAnswer = { status: number; body?: object; headers?: Record<string, string>; hang?: boolean; after?: Promise<void> };

/** Apple over cleartext HTTP/2: checks the relay's own token like Apple does, then gives the queued answer. */
export async function fakeApple(t: TestContext) {
  const received: Received[] = [];
  const answers: FakeAnswer[] = [];
  const sessions = new Set<ServerHttp2Session>();
  const server = createHttp2();
  server.on('session', (session) => { sessions.add(session); session.on('close', () => sessions.delete(session)); });
  server.on('stream', (stream, headers) => {
    let text = '';
    stream.on('error', () => {});
    stream.on('data', (chunk) => { text += chunk; });
    stream.on('end', async () => {
      received.push({ path: String(headers[':path']), headers, body: JSON.parse(text) });
      const [head, claims, signature] = String(headers.authorization).replace(/^bearer /, '').split('.');
      const good = verify('sha256', Buffer.from(`${head}.${claims}`), { key: appleKeys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'));
      const answer = good ? answers.shift() ?? { status: 200 } : { status: 403, body: { reason: 'InvalidProviderToken' } };
      if (answer.hang) return;
      await answer.after;
      stream.respond({ ':status': answer.status, ...answer.headers });
      stream.end(answer.body ? JSON.stringify(answer.body) : '');
    });
  });
  const origin = await listen(server);
  t.after(() => { for (const session of sessions) session.destroy(); server.close(); });
  return { origin, received, answers, sessions, server };
}

/** Google's token and message addresses on one server. */
export async function fakeGoogle(t: TestContext) {
  const received: Received[] = [];
  const answers: FakeAnswer[] = [];
  const tokenAnswers: FakeAnswer[] = [];
  const assertions: string[] = [];
  const server = createHttp((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += chunk; });
    request.on('end', () => {
      let answer: FakeAnswer;
      if (request.url === '/token') {
        assertions.push(new URLSearchParams(text).get('assertion')!);
        answer = tokenAnswers.shift() ?? { status: 200, body: { access_token: `google-access-${assertions.length}`, expires_in: 3600 } };
      } else {
        received.push({ path: request.url!, headers: request.headers, body: JSON.parse(text) });
        answer = answers.shift() ?? { status: 200, body: { name: 'projects/deft-test/messages/1' } };
      }
      if (answer.hang) return;
      response.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      response.end(JSON.stringify(answer.body ?? {}));
    });
  });
  const origin = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin, received, answers, tokenAnswers, assertions };
}

export function config(change: Partial<RelayConfig> = {}): RelayConfig {
  return {
    origin: ORIGIN,
    port: 0,
    sealKeys: [{ id: 'k1', key: randomBytes(32) }],
    apns: { keyId: 'KEYID12345', teamId: 'TEAMID1234', topic: 'ing.deft.app', privateKey: appleKeys.privateKey },
    fcm: { projectId: 'deft-test', clientEmail: 'relay@deft-test.example', privateKey: googleKeys.privateKey },
    trustedProxies: 0,
    limits: {
      devicesPerAddress: { max: 1000, windowMs: 60_000 },
      pushesPerAddress: { max: 1000, windowMs: 60_000 },
      pushesPerEndpoint: { max: 1000, windowMs: 60_000 },
    },
    ...change,
  };
}

export type Reply = { status: number; headers: Headers; body: any };

/** A running relay with both fake providers. */
export async function start(t: TestContext, change: Partial<RelayConfig> = {}, options: RelayOptions = {}) {
  const apple = await fakeApple(t);
  const google = await fakeGoogle(t);
  const log: LogEntry[] = [];
  const settings = config(change);
  const relay = createRelay(settings, {
    log: (entry) => log.push(entry),
    providerTimeoutMs: 500,
    origins: { apns: { production: apple.origin, sandbox: `${apple.origin}` }, fcm: { messages: google.origin, token: google.origin } },
    ...options,
  });
  const base = await listen(relay.server);
  t.after(() => relay.stop(0));

  const request = async (path: string, init: RequestInit): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  const register = (body: unknown, headers: Record<string, string> = {}) =>
    request('/v1/devices', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });
  const endpoint = async (key: ServerKey, platform: 'apns' | 'fcm' = 'apns', extra: object = {}) => {
    const reply = await register({ platform, token: platform === 'apns' ? APNS_TOKEN : FCM_TOKEN, application_server_key: key.publicKey, ...extra });
    if (reply.status !== 201) throw new Error(`registration answered ${reply.status}`);
    return new URL(reply.body.endpoint).pathname;
  };
  const push = (path: string, authorization: string | null, body: Buffer = Buffer.from('encrypted'), headers: Record<string, string> = {}) =>
    request(path, {
      method: 'POST', body: new Uint8Array(body),
      headers: { 'content-encoding': 'aes128gcm', ttl: '3600', ...(authorization ? { authorization } : {}), ...headers },
    });
  return { apple, google, log, relay, base, settings, request, register, endpoint, push };
}

/** What the phone does with a message (RFC 8291 and RFC 8188, one record). */
export function decrypt(body: Buffer, device: { privateKey: Buffer; publicKey: Buffer; auth: Buffer }): Buffer {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const senderKey = body.subarray(21, 21 + idLength);
  const record = body.subarray(21 + idLength);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(device.privateKey);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), device.publicKey, senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(senderKey), device.auth, info, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  return plain.subarray(0, plain.lastIndexOf(2));
}

