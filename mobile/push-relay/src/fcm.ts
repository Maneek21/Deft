import { sign, type KeyObject } from 'node:crypto';
import { errorCode, retryAfterSeconds, safeReason, type Outcome, type Outgoing, type Provider } from './provider.ts';

export type FcmConfig = { projectId: string; clientEmail: string; privateKey: KeyObject };
export type FcmOrigins = { messages: string; token: string };

/** Fixed here on purpose: a service account file also names a token address, and that one is not used. */
export const FCM_ORIGINS: FcmOrigins = { messages: 'https://fcm.googleapis.com', token: 'https://oauth2.googleapis.com' };

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const GOOGLE_AUDIENCE = 'https://oauth2.googleapis.com/token';

type ErrorBody = { error?: { status?: unknown; details?: unknown } };
type ErrorDetail = { '@type'?: unknown; errorCode?: unknown; fieldViolations?: unknown };

export class FcmProvider implements Provider {
  private access: { value: string; until: number } | null = null;
  private fetching: Promise<string> | null = null;
  private readonly config: FcmConfig;
  private readonly options: { origins: FcmOrigins; timeoutMs: number; now: () => number };

  constructor(config: FcmConfig, options: { origins: FcmOrigins; timeoutMs: number; now: () => number }) {
    this.config = config;
    this.options = options;
  }

  private async newAccessToken(): Promise<string> {
    const nowS = Math.floor(this.options.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({
      iss: this.config.clientEmail, scope: SCOPE, aud: GOOGLE_AUDIENCE, iat: nowS, exp: nowS + 3600,
    })}`;
    const assertion = `${unsigned}.${sign('sha256', Buffer.from(unsigned), this.config.privateKey).toString('base64url')}`;
    const response = await fetch(`${this.options.origins.token}/token`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.options.timeoutMs),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const body = await response.json().catch(() => null) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== 'string') {
      throw Object.assign(new Error('Google refused the service account'), { code: `TOKEN_HTTP_${response.status}`, refused: response.status < 500 && response.status !== 429 });
    }
    const life = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    this.access = { value: body.access_token, until: this.options.now() + Math.max(0, life - 300) * 1000 };
    return body.access_token;
  }

  /** One request for a token at a time, however many messages wait for it. */
  private accessToken(): Promise<string> {
    if (this.access && this.access.until > this.options.now()) return Promise.resolve(this.access.value);
    this.fetching ??= this.newAccessToken().finally(() => { this.fetching = null; });
    return this.fetching;
  }

  private async request(message: Outgoing, accessToken: string): Promise<{ status: number; body: ErrorBody | null; retryAfter: string | null }> {
    const response = await fetch(`${this.options.origins.messages}/v1/projects/${this.config.projectId}/messages:send`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.options.timeoutMs),
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: message.token,
          data: { d: message.body.toString('base64url') },
          android: { priority: 'HIGH', ttl: `${message.ttlSeconds}s` },
        },
      }),
    });
    const body = await response.json().catch(() => null) as ErrorBody | null;
    return { status: response.status, body, retryAfter: response.headers.get('retry-after') };
  }

  async send(message: Outgoing): Promise<Outcome> {
    try {
      const used = await this.accessToken();
      let answer = await this.request(message, used);
      if (answer.status === 401) {
        if (this.access?.value === used) this.access = null;
        answer = await this.request(message, await this.accessToken());
      }
      return outcome(answer);
    } catch (error) {
      const kind = (error as { refused?: unknown } | null)?.refused === true ? 'refused' : 'unavailable';
      return { kind, reason: errorCode(error) };
    }
  }

  close(): void { /* fetch keeps no connection that holds the process open */ }
}

function outcome({ status, body, retryAfter }: { status: number; body: ErrorBody | null; retryAfter: string | null }): Outcome {
  if (status === 200) return { kind: 'accepted' };
  const details: ErrorDetail[] = Array.isArray(body?.error?.details) ? body.error.details.filter((detail) => detail && typeof detail === 'object') : [];
  const code = details.map((detail) => detail.errorCode).find((value) => typeof value === 'string');
  const reason = safeReason(code ?? body?.error?.status, `HTTP_${status}`);
  // A plain 404 can also mean a wrong project, which is the relay's mistake and must not remove anybody's device.
  if (status === 404 && code === 'UNREGISTERED') return { kind: 'gone', reason };
  const badToken = details.some((detail) => Array.isArray(detail.fieldViolations)
    && detail.fieldViolations.some((violation: { field?: unknown } | null) => violation?.field === 'message.token'));
  if (status === 400 && badToken) return { kind: 'gone', reason };
  if (status === 429) return { kind: 'busy', reason, retryAfterSeconds: retryAfterSeconds(retryAfter) };
  if (status >= 500) return { kind: 'unavailable', reason };
  return { kind: 'refused', reason };
}
