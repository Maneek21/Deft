/**
 * Emails of a hosted workspace.
 *
 * Deft sends no email itself. With DEFT_HOSTED_MAIL=on the hosting service
 * sends it over the channel the workspace already uses for its seat statement:
 *
 *   POST <hosting service>/v1/cells/mail          ask for an email
 *   POST <hosting service>/v1/cells/mail/status   ask what became of an invitation's
 *   authorization: Bearer <the workspace's token>, content-type: application/json
 *
 * The invitation (`kind: 'invite'`) is described in lib/invite-mail.ts. Every
 * other request has exactly these fields:
 *
 *   cell_id     this workspace's id at the hosting service
 *   request_id  a version 4 UUID: the id of the link in the email, or for
 *               'unread' made from its token (mailRequestId). The same id is the
 *               same email, asked for again because no answer came, never a second one
 *   person_id   the person's account id
 *   kind        'confirm' | 'password_reset' | 'unread'
 *   to          one address
 *   token       a signed token (HS256 JWT), for the link in the email
 *   expires_at  when the link stops working (ISO 8601): 24 hours, 60 minutes
 *               and 30 days after the request
 *
 * and `kind: 'unread'` two more, whole numbers, never both 0:
 *
 *   unread_count   unread direct messages since the person was last here
 *   mention_count  unread mentions of them elsewhere since then
 *
 * The email's link opens a page of the workspace, with the token after `#` so
 * that no server logs it:
 *
 *   confirm         <workspace>/confirm-email#mail=<hex>
 *   password_reset  <workspace>/reset-password#mail=<hex>
 *   unread          <workspace>/stop-emails#mail=<hex>, to switch these emails
 *                   off (the way back to the messages is <workspace>/inbox)
 *
 * `<hex>` is the form an invitation's link has: the token's three parts, each
 * decoded from base64url and written in lower-case hexadecimal, joined by dots.
 * `#token=<token>` works as well.
 *
 * Answers: 202, the email is on its way. Anything else below 500 (400 or 404
 * for a kind the service does not know included): no email, and Deft does not
 * ask again. 5xx or no answer: Deft asks once more, with the same request.
 * After that only 202 and 404 say what became of the email: any other refusal
 * leaves open whether the first try sent it. An 'unread' without an answer is
 * asked for again for up to 24 hours, always with the same request_id and
 * token; its two counts may have changed by then.
 *
 * No names and no text go along. Neither an address nor a token is ever
 * logged, and no failure here is thrown or reported. DEFT_TELEMETRY does not
 * apply: these are not telemetry.
 *
 * Self-hosted Deft never asks.
 */
import { createHash } from 'node:crypto';
import { isPausedStart, PausedStartError } from './paused-start.js';
import { controlPlaneTarget, type ControlPlaneTarget } from './telemetry/settings.js';

export type MailKind = 'invite' | 'confirm' | 'password_reset' | 'unread';

/**
 * What the hosting service made of a request: 'queued' (202), 'refused' (it
 * will not send it), 'unknown' (it does not offer this email), 'skipped'
 * (not asked, because of the pause or a start for reading only), 'no_answer'
 * (no proper answer to a try, so it may have been written down), or null:
 * there is no such service.
 */
export type MailAnswer = 'queued' | 'refused' | 'unknown' | 'skipped' | 'no_answer' | null;

/** Nothing was sent, for sure. */
export const neverSent = (answer: MailAnswer): boolean => answer !== 'queued' && answer !== 'no_answer';

const PAUSE_MS = 60 * 1000;

/** Test seams. */
export const hostedMailDeps = {
  env: process.env,
  fetch: (input: string, init: RequestInit): Promise<Response> => fetch(input, init),
  now: (): number => Date.now(),
  /** How long each try may take: five seconds in all. */
  triesMs: [3_000, 2_000],
};

export const HOSTED_MAIL_SETTING = 'DEFT_HOSTED_MAIL';

/** Only a hosted workspace with mail switched on can ask for email. */
export function mailTarget(): ControlPlaneTarget | null {
  const { env } = hostedMailDeps;
  return env[HOSTED_MAIL_SETTING] === 'on' ? controlPlaneTarget(env) : null;
}

/**
 * The email's id, made from the link's token (its SHA-256, in the form of a
 * version 4 UUID). The same link is the same email, however often it is asked
 * for, and its state can be asked for later from the stored token alone.
 */
export function mailRequestId(token: string): string {
  const hash = createHash('sha256').update(token).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

// A service that does not answer must not hold up someone inviting a whole
// team: after a try without a proper answer nobody asks for that kind until this time.
// Not for a password reset: nobody waits for that one, and one person's try must not cost another theirs.
const pausedUntil = new Map<MailKind, number>();

export function forgetMailPauseForTest(): void {
  pausedUntil.clear();
}

export function postToMailService(target: ControlPlaneTarget, path: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  if (isPausedStart()) return Promise.reject(new PausedStartError('hosted mail'));
  return hostedMailDeps.fetch(`${target.baseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cell_id: target.cellId, ...body }),
    redirect: 'error',
    signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Ask for one email. Never throws. `linkStands` says whether the link still
 * counts. It is asked before the second try: by then the link may be used,
 * revoked or replaced, and an email with a dead one must not go out. Once
 * `signal` is aborted there is no other try.
 */
export async function askForMail(
  kind: MailKind, body: Record<string, unknown>, linkStands: () => Promise<boolean>, signal?: AbortSignal,
): Promise<MailAnswer> {
  const target = mailTarget();
  if (!target) return null;
  if (hostedMailDeps.now() < (pausedUntil.get(kind) ?? 0)) return 'skipped';
  for (const [tried, timeoutMs] of hostedMailDeps.triesMs.entries()) {
    try {
      if (tried > 0 && !await linkStands()) break;
      const res = await postToMailService(target, '/v1/cells/mail', body, timeoutMs, signal);
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 500) {
        pausedUntil.delete(kind);
        if (res.status === 404) return 'unknown';
        if (res.status === 202) return 'queued';
        // A second try means that the first got no answer, and that one may still arrive.
        return tried > 0 ? 'no_answer' : 'refused';
      }
    } catch (error) {
      if (error instanceof PausedStartError) return 'skipped';
      // No answer: it may have been written down, so the second try is the same email.
    }
    if (signal?.aborted) break;
    if (kind !== 'password_reset') pausedUntil.set(kind, hostedMailDeps.now() + PAUSE_MS);
  }
  return 'no_answer';
}

/** Ask for an email to a person who has an account. */
export function askForPersonMail(mail: {
  kind: Exclude<MailKind, 'invite'>;
  requestId: string;
  personId: string;
  to: string;
  token: string;
  expiresAt: Date;
  counts?: { unread_count: number; mention_count: number };
  linkStands: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<MailAnswer> {
  return askForMail(mail.kind, {
    request_id: mail.requestId,
    person_id: mail.personId,
    kind: mail.kind,
    to: mail.to,
    token: mail.token,
    expires_at: mail.expiresAt.toISOString(),
    ...mail.counts,
  }, mail.linkStands, mail.signal);
}
