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
import jwt from 'jsonwebtoken';
import { askForMail, forgetMailPauseForTest, hostedMailDeps, mailRequestId, mailTarget, postToMailService } from './hosted-mail.js';

export type InviteMailState = 'queued' | 'sent' | 'not_sent';
/** What an invitation's answer says about its email. Empty when there is no such service. */
export type InviteMailAnswer = { email?: 'queued' | 'not_sent' };

const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_IDS = 50;
/** Older links are not asked about. */
const STATUS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** After this long without news, an email is not coming. */
const NO_NEWS_MS = 60 * 60 * 1000;

/** The sending code is shared with the other emails (lib/hosted-mail.ts). */
export { forgetMailPauseForTest as forgetInviteMailPauseForTest, hostedMailDeps as inviteMailDeps, mailRequestId as inviteMailRequestId };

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
  const answer = await askForMail('invite', {
    request_id: mailRequestId(invite.token),
    invite_id: invite.personId,
    kind: 'invite',
    to: invite.to,
    token: invite.token,
    expires_at: invite.expiresAt?.toISOString(),
  }, invite.linkStands);
  if (answer === null || answer === 'unknown') return {};
  return { email: answer === 'queued' ? 'queued' : 'not_sent' };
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
  const target = mailTarget();
  if (!target) return {};
  const now = hostedMailDeps.now();
  const asked = pending
    .map(({ id, token }) => ({ id, requestId: mailRequestId(token), madeAt: linkMadeAt(token) ?? 0 }))
    .filter(({ madeAt }) => now - madeAt <= STATUS_MAX_AGE_MS)
    .sort((a, b) => b.madeAt - a.madeAt)
    .slice(0, STATUS_MAX_IDS);
  if (asked.length === 0) return {};
  try {
    const res = await postToMailService(target, '/v1/cells/mail/status', { request_ids: asked.map(({ requestId }) => requestId) }, STATUS_TIMEOUT_MS);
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
