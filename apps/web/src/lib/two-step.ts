import { api, storedAccount } from './api';
import { thisBrowserPush } from './browser-push';
import { deftApp, thisAppPush } from './deft-app';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const ENROL_TOKEN_KEY = 'deft-two-step-enrol-token';
const ENROL_REASON_KEY = 'deft-two-step-enrol-reason';

/** What a sign-in returns instead of a session when a second step is due.
 * `reason: 'recovery_code'`: the person signed in with a recovery code and
 * must set up a new authenticator before anything else. */
export type TwoStepPending = {
  status: 'code_required' | 'enrolment_required';
  token: string;
  expires_at: string;
  reason?: 'recovery_code';
};

export type TwoStepStatus = {
  enabled: boolean;
  confirmed_at: string | null;
  recovery_codes_remaining: number;
  required: boolean;
  can_disable: boolean;
};

export type TwoStepSession = { accessToken: string; refreshToken: string };

export function readTwoStepPending(data: unknown): TwoStepPending | null {
  const value = (data as { two_step?: Partial<TwoStepPending> } | null)?.two_step;
  if (!value || typeof value.token !== 'string') return null;
  if (value.status !== 'code_required' && value.status !== 'enrolment_required') return null;
  return {
    status: value.status, token: value.token, expires_at: String(value.expires_at ?? ''),
    ...(value.status === 'enrolment_required' && value.reason === 'recovery_code' ? { reason: 'recovery_code' as const } : {}),
  };
}

/** The enrol-only token lives for this tab only and is never a session. */
export function storeEnrolToken(token: string, reason?: TwoStepPending['reason']): void {
  try {
    sessionStorage.setItem(ENROL_TOKEN_KEY, token);
    if (reason) sessionStorage.setItem(ENROL_REASON_KEY, reason);
    else sessionStorage.removeItem(ENROL_REASON_KEY);
  } catch { /* storage is refused: the setup page says to sign in */ }
}
export function takeEnrolToken(): string | null {
  try {
    return sessionStorage.getItem(ENROL_TOKEN_KEY);
  } catch {
    // Storage is refused: no setup is under way here.
    return null;
  }
}
/** Why the stored enrol-only token was issued, if it was a recovery code. */
export function takeEnrolReason(): TwoStepPending['reason'] {
  try {
    return sessionStorage.getItem(ENROL_REASON_KEY) === 'recovery_code' ? 'recovery_code' : undefined;
  } catch {
    return undefined;
  }
}
/** Where a signed-out workspace page sends this tab: back to setup while it
 * holds an enrol-only token (a sign-in would throw that away), else sign-in. */
export function signedOutDestination(): '/two-step-setup' | '/login' {
  return takeEnrolToken() ? '/two-step-setup' : '/login';
}
export function clearEnrolToken(): void {
  try {
    sessionStorage.removeItem(ENROL_TOKEN_KEY);
    sessionStorage.removeItem(ENROL_REASON_KEY);
  } catch { /* storage is refused: nothing was stored */ }
}

export class TwoStepError extends Error {
  constructor(message: string, public readonly code: string, public readonly status: number) {
    super(message);
  }
}

/**
 * Calls a two-step route. With an enrol-only token the request carries that
 * token and nothing else; otherwise it goes through the signed-in client.
 */
async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown, enrolToken?: string | null): Promise<T> {
  const url = `/api/auth/two-step${path}`;
  const res = enrolToken
    ? await fetch(`${API_URL}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${enrolToken}` },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    })
    : method === 'GET' ? await api.get(url) : await api.post(url, body ?? {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new TwoStepError(twoStepMessage(data?.code, data?.error, data?.retry_after_seconds), String(data?.code ?? 'ERROR'), res.status);
  }
  return data as T;
}

export function twoStepMessage(
  code: unknown, fallback?: unknown, retryAfterSeconds?: unknown, method: 'app' | 'recovery' = 'app',
): string {
  switch (code) {
    case 'TWO_STEP_CODE_INVALID':
      return method === 'recovery'
        ? 'That recovery code is not right. Check your saved recovery codes and try again.'
        : 'That code is not right. Check your authenticator app and try again.';
    case 'TWO_STEP_CHALLENGE_DEAD': return 'Too many wrong codes. Sign in again.';
    case 'TWO_STEP_CHALLENGE_INVALID': return 'This sign-in has expired. Sign in again.';
    case 'TWO_STEP_LOCKED': {
      const seconds = Number(retryAfterSeconds);
      const wait = Number.isFinite(seconds) && seconds > 0
        ? (seconds >= 90 ? `${Math.ceil(seconds / 60)} minutes` : `${Math.ceil(seconds)} seconds`)
        : 'a while';
      return `Too many wrong codes. Wait ${wait} and try again.`;
    }
    case 'TWO_STEP_REQUIRED_FOR_ROLE': return 'Owners and admins must keep two-step verification on.';
    case 'TWO_STEP_CODE_REQUIRED': return 'Enter a current code or a recovery code to replace your authenticator.';
    case 'TWO_STEP_ENROLMENT_REQUIRED':
    case 'INVALID_TOKEN': return 'Sign in again to continue.';
    default: return typeof fallback === 'string' && fallback ? fallback : 'Something went wrong. Try again.';
  }
}

/** Setting up an authenticator can end every other sign-in with its notifications. Those of this browser or phone go on. */
async function pushThatStays(enrolToken?: string | null): Promise<{ this_browser_push?: string }> {
  if (enrolToken) return {};
  const app = deftApp();
  const hash = await (app ? thisAppPush(app, storedAccount()) : thisBrowserPush());
  return hash ? { this_browser_push: hash } : {};
}

export const twoStepApi = {
  status: () => request<TwoStepStatus>('GET', ''),
  startEnrolment: async (proof: { code?: string; recovery_code?: string; current_password?: string }, enrolToken?: string | null) =>
    request<{ secret: string; otpauth_url: string }>('POST', '/enrol/start', { ...proof, ...await pushThatStays(enrolToken) }, enrolToken),
  confirmEnrolment: async (code: string, enrolToken?: string | null) =>
    request<{ recovery_codes: string[] } & Partial<TwoStepSession>>('POST', '/enrol/confirm', { code, ...await pushThatStays(enrolToken) }, enrolToken),
  regenerateRecoveryCodes: (code: string) => request<{ recovery_codes: string[] }>('POST', '/recovery-codes', { code }),
  disable: (code: string) => request<{ success: true }>('POST', '/disable', { code }),
};

/**
 * The second call of a sign-in: challenge plus a code or a recovery code. A
 * code gives a session; a recovery code gives only an enrol-only token, for
 * setting up a new authenticator first.
 */
export async function exchangeTwoStepChallenge(challengeToken: string, proof: { code: string } | { recovery_code: string }): Promise<TwoStepSession | TwoStepPending> {
  const res = await fetch(`${API_URL}/api/auth/two-step/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge_token: challengeToken, ...proof }),
  });
  const data = await res.json().catch(() => ({}));
  const pending = res.ok ? readTwoStepPending(data) : null;
  if (pending?.status === 'enrolment_required') return pending;
  if (!res.ok || typeof data.accessToken !== 'string' || typeof data.refreshToken !== 'string') {
    const method = 'recovery_code' in proof ? 'recovery' : 'app';
    const message = twoStepMessage(data?.code, data?.error, data?.retry_after_seconds, method);
    throw new TwoStepError(message, String(data?.code ?? 'ERROR'), res.status);
  }
  return { accessToken: data.accessToken, refreshToken: data.refreshToken };
}
