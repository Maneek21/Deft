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

export function isDoNotDisturb(statusText: string | null | undefined): boolean {
  return statusText === DO_NOT_DISTURB_STATUS;
}

export const INBOX_THROUGH_DO_NOT_DISTURB = { respectDnd: false } as const;
