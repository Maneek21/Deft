/**
 * Do Not Disturb (users.status_text) for everything said to a person by name:
 * a native @mention, a document mention, a keyword alert, an @all / @here /
 * @channel that reaches them. One rule, kept here
 * so its users cannot drift apart:
 *
 * - Do Not Disturb never drops it. Its notification and Inbox item are made
 *   (spread INBOX_THROUGH_DO_NOT_DISTURB into the notification policy options).
 * - Only the browser alert is held: an alert that would leave while the person
 *   is on Do Not Disturb is not sent (web-push.ts, sendAttentionDelivery), unless
 *   it is critical. The Inbox item stays.
 */
export const DO_NOT_DISTURB_STATUS = 'Do Not Disturb';

export function isDoNotDisturb(
  statusText: string | null | undefined,
  expiresAt: Date | null,
  now = Date.now(),
): boolean {
  // The stored text can outlive a timed status until someone reads the member list.
  return statusText === DO_NOT_DISTURB_STATUS && (expiresAt === null || expiresAt.getTime() > now);
}

type Status = { status_emoji: string | null; status_text: string | null; status_expires_at: Date | null };

/** `person` without a status whose end time has passed. It can stay stored until someone reads the member list. */
export function withoutEndedStatus<T extends Status>(person: T, now = Date.now()): T {
  if (person.status_expires_at === null || person.status_expires_at.getTime() > now) return person;
  return { ...person, status_emoji: null, status_text: null, status_expires_at: null };
}

export const INBOX_THROUGH_DO_NOT_DISTURB = { respectDnd: false } as const;
