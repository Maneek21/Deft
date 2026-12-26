import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { APNS_ORIGINS, ApnsProvider, type ApnsOrigins } from './apns.ts';
import type { RelayConfig } from './config.ts';
import { parseDevice, type Platform } from './device.ts';
import { FCM_ORIGINS, FcmProvider, type FcmOrigins } from './fcm.ts';
import { callerAddress, RateLimiter } from './limits.ts';
import type { Outcome, Provider } from './provider.ts';
import { Sealer } from './seal.ts';
import { checkVapid } from './vapid.ts';

/** Apple and Google take 4,096 bytes; this much still fits after base64url and the text around it. */
export const MAX_PUSH_BYTES = 2800;
const MAX_DEVICE_BYTES = 4096;
const MAX_TTL_S = 28 * 24 * 60 * 60;

export type LogEntry = { route: string; status: number; code?: string; platform?: Platform; reason?: string; ms: number };
type Answer = { status: number; body?: object; code?: string; platform?: Platform; reason?: string; retryAfter?: number };

export type RelayOptions = {
  log?: (entry: LogEntry) => void;
  now?: () => number;
  providerTimeoutMs?: number;
  bodyTimeoutMs?: number;
  /** For tests only: never read from a setting or from a request. */
  origins?: { apns?: ApnsOrigins; fcm?: FcmOrigins };
};

const refuse = (status: number, code: string, error: string, extra: Partial<Answer> = {}): Answer => ({ status, code, body: { error, code }, ...extra });

/** Reads at most `max` bytes. Null when there are more, which are neither kept nor waited for. */
function readBody(request: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    if (Number(request.headers['content-length'] ?? 0) > max) { resolve(null); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) { chunks.length = 0; resolve(null); return; }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
    request.on('close', () => reject(new Error('closed')));
  });
}

export type Relay = {
  handler: (request: IncomingMessage, response: ServerResponse) => void;
  server: Server;
  /** Takes no new requests, lets the ones under way finish for up to `graceMs`, then closes everything. */
  stop: (graceMs?: number) => Promise<void>;
};

export function createRelay(config: RelayConfig, options: RelayOptions = {}): Relay {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((entry: LogEntry) => { console.log(JSON.stringify({ time: new Date(now()).toISOString(), ...entry })); });
  const timeoutMs = options.providerTimeoutMs ?? 10_000;
  const sealer = new Sealer(config.sealKeys);
  const providers: Record<Platform, Provider | null> = {
    apns: config.apns && new ApnsProvider(config.apns, { origins: options.origins?.apns ?? APNS_ORIGINS, timeoutMs, now }),
    fcm: config.fcm && new FcmProvider(config.fcm, { origins: options.origins?.fcm ?? FCM_ORIGINS, timeoutMs, now }),
  };
  let stopping = false;
  const deviceLimit = new RateLimiter(config.limits.devicesPerAddress);
  const addressLimit = new RateLimiter(config.limits.pushesPerAddress);
  const endpointLimit = new RateLimiter(config.limits.pushesPerEndpoint);

  const tooMany = (seconds: number) => refuse(429, 'RATE_LIMITED', 'Too many requests', { retryAfter: seconds });
  const notConfigured = (platform: Platform) => refuse(503, 'PLATFORM_NOT_CONFIGURED',
    `This relay does not send to ${platform === 'apns' ? 'Apple' : 'Google'} devices`, { platform });

  function register(body: Buffer, address: string): Answer {
    const wait = deviceLimit.take(address, now());
    if (wait) return tooMany(wait);
    let value: unknown;
    try { value = JSON.parse(body.toString('utf8')); } catch { value = null; }
    const device = parseDevice(value);
    if (!device) return refuse(400, 'BAD_DEVICE', 'The device fields are not valid');
    if (!providers[device.platform]) return notConfigured(device.platform);
    return { status: 201, platform: device.platform, body: { endpoint: `${config.origin}/v1/push/${sealer.seal(device)}` } };
  }

  async function push(request: IncomingMessage, sealed: string, body: Buffer, address: string): Promise<Answer> {
    const wait = addressLimit.take(address, now());
    if (wait) return tooMany(wait);
    const device = sealer.open(sealed);
    if (!device) return refuse(400, 'BAD_ENDPOINT', 'This endpoint is not valid');
    const { platform } = device;
    const vapid = checkVapid(request.headers.authorization, { audience: config.origin, applicationServerKey: device.applicationServerKey, now: now() });
    if (!vapid.ok) return refuse(vapid.status, vapid.code, 'The VAPID token is missing or does not allow this', { platform });
    if (body.length === 0 || request.headers['content-encoding'] !== 'aes128gcm') {
      return refuse(400, 'BAD_MESSAGE', 'The message must be encrypted with aes128gcm', { platform });
    }
    const ttl = request.headers.ttl;
    if (typeof ttl !== 'string' || !/^\d{1,10}$/.test(ttl)) return refuse(400, 'BAD_TTL', 'The TTL header is missing or not a number', { platform });
    const provider = providers[platform];
    if (!provider) return notConfigured(platform);
    // Counted by the device and the server key, not by the endpoint's text: one device can be sealed many times.
    // Only a sender that proved itself is counted, so nobody else can use up a device's allowance.
    const endpointWait = endpointLimit.take(
      createHash('sha256').update(`${platform} ${device.token} ${device.applicationServerKey}`).digest('base64'), now());
    if (endpointWait) return { ...tooMany(endpointWait), platform };
    const outcome = await provider.send({ token: device.token, sandbox: device.sandbox, body, ttlSeconds: Math.min(MAX_TTL_S, Number(ttl)) });
    return { ...answerFor(outcome), platform, ...('reason' in outcome ? { reason: outcome.reason } : {}) };
  }

  async function route(request: IncomingMessage, address: string): Promise<{ route: string; answer: Answer }> {
    // Compared as text and never resolved, so nothing in it can lead anywhere else.
    const path = (request.url ?? '').split('?')[0]!;
    const { method } = request;
    if (path === '/health' && (method === 'GET' || method === 'HEAD')) {
      return { route: 'health', answer: { status: 200, body: { status: 'ok', apns: providers.apns !== null, fcm: providers.fcm !== null } } };
    }
    const sealed = path.startsWith('/v1/push/') ? path.slice('/v1/push/'.length) : null;
    const name = path === '/v1/devices' ? 'devices' : sealed ? 'push' : null;
    if (!name) return { route: 'unknown', answer: refuse(404, 'NOT_FOUND', 'Not found') };
    if (method !== 'POST') return { route: name, answer: refuse(405, 'METHOD_NOT_ALLOWED', 'Use POST') };
    const body = await readBody(request, name === 'devices' ? MAX_DEVICE_BYTES : MAX_PUSH_BYTES);
    if (!body) return { route: name, answer: refuse(413, 'TOO_LARGE', 'The body is too large') };
    return { route: name, answer: name === 'devices' ? register(body, address) : await push(request, sealed!, body, address) };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = now();
    const forwarded = request.headers['x-forwarded-for'];
    const address = callerAddress(request.socket.remoteAddress, Array.isArray(forwarded) ? forwarded.join(',') : forwarded, config.trustedProxies);
    let result: { route: string; answer: Answer };
    try {
      result = await route(request, address);
    } catch {
      // The caller went away while sending, or a mistake in this file. Nothing about the request is logged.
      result = { route: 'failed', answer: refuse(500, 'INTERNAL', 'The relay failed') };
    }
    const { answer } = result;
    if (!response.destroyed) {
      const text = Buffer.from(JSON.stringify(answer.body ?? {}));
      response.writeHead(answer.status, {
        'content-type': 'application/json',
        'content-length': text.length,
        'cache-control': 'no-store',
        ...(answer.retryAfter ? { 'retry-after': String(answer.retryAfter) } : {}),
        // What is left of an unread body is not worth reading, and a stopping relay keeps no connection open.
        ...(request.complete && !stopping ? {} : { connection: 'close' }),
      });
      response.end(request.method === 'HEAD' ? undefined : text);
      if (!request.complete) request.resume();
    }
    if (result.route !== 'health') {
      log({
        route: result.route, status: answer.status, ms: now() - started,
        ...(answer.code ? { code: answer.code } : {}),
        ...(answer.platform ? { platform: answer.platform } : {}),
        ...(answer.reason ? { reason: answer.reason } : {}),
      });
    }
  }

  const handler = (request: IncomingMessage, response: ServerResponse) => { void handle(request, response); };
  const receiveMs = options.bodyTimeoutMs ?? 15_000;
  const server = createServer({
    requestTimeout: receiveMs,
    headersTimeout: Math.min(10_000, receiveMs),
    keepAliveTimeout: 65_000,
    connectionsCheckingInterval: Math.min(5_000, receiveMs),
    maxHeaderSize: 16_384,
  }, handler);
  server.maxConnections = 10_000;

  const stop = async (graceMs = 12_000) => {
    stopping = true;
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), graceMs);
    await closed;
    clearTimeout(force);
    providers.apns?.close();
    providers.fcm?.close();
  };
  return { handler, server, stop };
}

function answerFor(outcome: Outcome): Answer {
  switch (outcome.kind) {
    case 'accepted': return { status: 201 };
    case 'gone': return refuse(410, 'DEVICE_GONE', 'This device no longer takes notifications');
    case 'too-large': return refuse(413, 'TOO_LARGE', 'The body is too large');
    case 'busy': return refuse(429, 'PROVIDER_BUSY', 'Too many notifications', { retryAfter: outcome.retryAfterSeconds });
    case 'unavailable': return refuse(503, 'PROVIDER_UNAVAILABLE', 'The push provider did not answer');
    case 'refused': return refuse(502, 'PROVIDER_REFUSED', 'The push provider refused the message');
  }
}
