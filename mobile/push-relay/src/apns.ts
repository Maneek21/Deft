import { sign, type KeyObject } from 'node:crypto';
import { connect, constants, type ClientHttp2Session } from 'node:http2';
import { errorCode, retryAfterSeconds, safeReason, type Outcome, type Outgoing, type Provider } from './provider.ts';

export type ApnsConfig = { keyId: string; teamId: string; privateKey: KeyObject; topic: string };
export type ApnsOrigins = { production: string; sandbox: string };

export const APNS_ORIGINS: ApnsOrigins = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

/** Apple wants a token no older than an hour, and not a new one more often than every 20 minutes. */
const TOKEN_LIFE_MS = 45 * 60_000;
const TOKEN_MIN_AGE_MS = 20 * 60_000;
const IDLE_MS = 5 * 60_000;
const MAX_ANSWER = 4096;

type Answer = { status: number; reason: string; retryAfter: unknown };

export class ApnsProvider implements Provider {
  private readonly sessions = new Map<string, ClientHttp2Session>();
  private token: { value: string; madeAt: number } | null = null;
  private readonly config: ApnsConfig;
  private readonly options: { origins: ApnsOrigins; timeoutMs: number; now: () => number };

  constructor(config: ApnsConfig, options: { origins: ApnsOrigins; timeoutMs: number; now: () => number }) {
    this.config = config;
    this.options = options;
  }

  private providerToken(): string {
    const now = this.options.now();
    if (this.token && now - this.token.madeAt < TOKEN_LIFE_MS) return this.token.value;
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'ES256', kid: this.config.keyId })}.${part({ iss: this.config.teamId, iat: Math.floor(now / 1000) })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.config.privateKey, dsaEncoding: 'ieee-p1363' });
    this.token = { value: `${unsigned}.${signature.toString('base64url')}`, madeAt: now };
    return this.token.value;
  }

  private forget(session: ClientHttp2Session): void {
    for (const [origin, open] of this.sessions) if (open === session) this.sessions.delete(origin);
  }

  private session(origin: string): ClientHttp2Session {
    const open = this.sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const session = connect(origin);
    const forget = () => this.forget(session);
    session.on('error', forget);
    session.on('close', forget);
    // Apple is ending this connection: what is on it finishes, the next message opens a new one.
    session.on('goaway', () => { forget(); if (!session.destroyed) session.close(); });
    // Nothing for minutes, far longer than a message may take: nothing is left on it.
    session.setTimeout(IDLE_MS, () => { forget(); session.destroy(); });
    session.unref();
    this.sessions.set(origin, session);
    return session;
  }

  private request(message: Outgoing, providerToken: string): Promise<Answer> {
    const session = this.session(message.sandbox ? this.options.origins.sandbox : this.options.origins.production);
    const payload = JSON.stringify({
      aps: { alert: { title: 'Deft', body: 'Open Deft to review.' }, 'mutable-content': 1, sound: 'default' },
      d: message.body.toString('base64url'),
    });
    return new Promise((resolve, reject) => {
      const stream = session.request({
        [constants.HTTP2_HEADER_METHOD]: 'POST',
        [constants.HTTP2_HEADER_PATH]: `/3/device/${message.token}`,
        authorization: `bearer ${providerToken}`,
        'apns-topic': this.config.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // 0 tells Apple to try once and not keep the message, which is what a TTL of 0 means.
        'apns-expiration': String(message.ttlSeconds === 0 ? 0 : Math.floor(this.options.now() / 1000) + message.ttlSeconds),
        'content-type': 'application/json',
      });
      const timer = setTimeout(() => {
        reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
        // A connection that does not answer is not used again; other messages on it have their own time.
        this.forget(session);
        stream.close(constants.NGHTTP2_CANCEL);
        session.close();
      }, this.options.timeoutMs);
      let status = 0;
      let retryAfter: unknown;
      let text = '';
      stream.setEncoding('utf8');
      stream.on('response', (headers) => { status = Number(headers[':status']); retryAfter = headers['retry-after']; });
      stream.on('data', (chunk: string) => { if (text.length < MAX_ANSWER) text += chunk; });
      stream.on('error', (error) => { clearTimeout(timer); reject(error); });
      stream.on('close', () => {
        clearTimeout(timer);
        if (!status) { reject(Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' })); return; }
        let reason: unknown;
        try { reason = (JSON.parse(text) as { reason?: unknown }).reason; } catch { /* no reason given */ }
        resolve({ status, reason: safeReason(reason, `HTTP_${status}`), retryAfter });
      });
      stream.end(payload);
    });
  }

  async send(message: Outgoing): Promise<Outcome> {
    try {
      const used = this.providerToken();
      let answer = await this.request(message, used);
      if (answer.status === 403 && answer.reason === 'ExpiredProviderToken') {
        // Another message may have made a new token while this one was under way; then that one is used.
        if (this.token?.value === used && this.options.now() - this.token.madeAt >= TOKEN_MIN_AGE_MS) this.token = null;
        if (this.token?.value !== used) answer = await this.request(message, this.providerToken());
      }
      return outcome(answer);
    } catch (error) {
      return { kind: 'unavailable', reason: errorCode(error) };
    }
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

function outcome({ status, reason, retryAfter }: Answer): Outcome {
  if (status === 200) return { kind: 'accepted' };
  // BadDeviceToken: Apple never gave out this token for this environment, so it can never work.
  if (status === 410 || (status === 400 && reason === 'BadDeviceToken')) return { kind: 'gone', reason };
  if (status === 413) return { kind: 'too-large', reason };
  if (status === 429 && reason !== 'TooManyProviderTokenUpdates') return { kind: 'busy', reason, retryAfterSeconds: retryAfterSeconds(retryAfter) };
  if (status >= 500) return { kind: 'unavailable', reason };
  return { kind: 'refused', reason };
}
