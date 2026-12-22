/**
 * Invitation emails. Hosted workspaces only.
 *
 * Deft sends no email itself. On a hosted workspace the hosting service emails
 * the link of an invitation somebody just made, over the channel the workspace
 * already uses for its seat statement:
 *
 *   POST <hosting service>/v1/cells/mail          ask for the email
 *   POST <hosting service>/v1/cells/mail/status   ask what became of it
 *
 * Only the invitation's address, its link token and its expiry go along: no
 * names and no text. Neither the address nor the token is ever logged, and no
 * failure here is thrown or reported: the invitation is made already, and its
 * link is on the inviter's screen. DEFT_TELEMETRY does not apply, because a
 * person asked for this email.
 *
 * Self-hosted Deft never asks.
 */
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { controlPlaneTarget, type ControlPlaneTarget } from './telemetry/settings.js';

export type InviteMailState = 'queued' | 'sent' | 'not_sent';
/** What an invitation's answer says about its email. Empty when there is no such service. */
export type InviteMailAnswer = { email?: 'queued' | 'not_sent' };

const PAUSE_MS = 60 * 1000;
const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_IDS = 50;
/** Older links are not asked about. */
const STATUS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** After this long without news, an email is not coming. */
const NO_NEWS_MS = 60 * 60 * 1000;

/** Test seams. */
export const inviteMailDeps = {
  env: process.env,
  fetch: (input: string, init: RequestInit): Promise<Response> => fetch(input, init),
  now: (): number => Date.now(),
  /** How long each try may take: five seconds in all. */
  triesMs: [3_000, 2_000],
};

/**
 * The email's id, made from the link's token (its SHA-256, in the form of a
 * version 4 UUID). The same link is the same email, however often it is asked
 * for, and its state can be asked for later from the stored token alone.
 */
export function inviteMailRequestId(token: string): string {
  const hash = createHash('sha256').update(token).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

// A service that does not answer must not hold up someone inviting a whole
// team: after a try without a proper answer nobody is asked until this time.
let pausedUntil = 0;

export function forgetInviteMailPauseForTest(): void {
  pausedUntil = 0;
}

function post(target: ControlPlaneTarget, path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
  return inviteMailDeps.fetch(`${target.baseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cell_id: target.cellId, ...body }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Ask for the email of an invitation that is saved. Never throws. */
export async function sendInviteMail(invite: {
  /**
   * The invited person's account. It stands for the invitation, because it
   * stays the same when one is revoked and made again: a newer link then takes
   * the place of an older one that was not emailed yet.
   */
  personId: string;
  to: string;
  token: string;
  expiresAt: Date | null;
  /**
   * Whether the link still counts. Asked before the second try: by then someone
   * may have revoked the invitation or made a new link, and an email with the
   * dead one must not come after theirs.
   */
  linkStands: () => Promise<boolean>;
}): Promise<InviteMailAnswer> {
  const target = controlPlaneTarget(inviteMailDeps.env);
  if (!target) return {};
  if (inviteMailDeps.now() < pausedUntil) return { email: 'not_sent' };
  for (const [tried, timeoutMs] of inviteMailDeps.triesMs.entries()) {
    try {
      if (tried > 0 && !await invite.linkStands()) break;
      const res = await post(target, '/v1/cells/mail', {
        request_id: inviteMailRequestId(invite.token),
        invite_id: invite.personId,
        kind: 'invite',
        to: invite.to,
        token: invite.token,
        expires_at: invite.expiresAt?.toISOString(),
      }, timeoutMs);
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 500) {
        pausedUntil = 0;
        if (res.status === 404) return {};
        return { email: res.status === 202 ? 'queued' : 'not_sent' };
      }
    } catch {
      // No answer: it may have been written down, so the second try is the same email.
    }
    pausedUntil = inviteMailDeps.now() + PAUSE_MS;
  }
  return { email: 'not_sent' };
}

function linkMadeAt(token: string): number | null {
  const claims = jwt.decode(token);
  return claims && typeof claims !== 'string' && typeof claims.iat === 'number' ? claims.iat * 1000 : null;
}

/**
 * What became of the emails of these pending invitations, by invitation id:
 * the newest 50 links of the last 30 days. One without news is left out for an
 * hour, then not sent. Empty when the service does not answer.
 */
export async function inviteMailStates(pending: Array<{ id: string; token: string }>): Promise<Record<string, InviteMailState>> {
  const target = controlPlaneTarget(inviteMailDeps.env);
  if (!target) return {};
  const now = inviteMailDeps.now();
  const asked = pending
    .map(({ id, token }) => ({ id, requestId: inviteMailRequestId(token), madeAt: linkMadeAt(token) ?? 0 }))
    .filter(({ madeAt }) => now - madeAt <= STATUS_MAX_AGE_MS)
    .sort((a, b) => b.madeAt - a.madeAt)
    .slice(0, STATUS_MAX_IDS);
  if (asked.length === 0) return {};
  try {
    const res = await post(target, '/v1/cells/mail/status', { request_ids: asked.map(({ requestId }) => requestId) }, STATUS_TIMEOUT_MS);
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return {};
    }
    const states = (await res.json() as { states?: unknown } | null)?.states;
    if (!states || typeof states !== 'object' || Array.isArray(states)) return {};
    return Object.fromEntries(asked.flatMap(({ id, requestId, madeAt }): Array<[string, InviteMailState]> => {
      const state = (states as Record<string, unknown>)[requestId];
      if (state === 'queued' || state === 'sent' || state === 'not_sent') return [[id, state]];
      return now - madeAt < NO_NEWS_MS ? [] : [[id, 'not_sent']];
    }));
  } catch {
    return {};
  }
}
