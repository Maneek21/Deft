import type { notificationTypeEnum } from '@deft/db/schema';

/** The labels schema.ts's `notificationTypeEnum` declares: the type Drizzle
 * gives `notifications.type`. */
export type NotificationType = (typeof notificationTypeEnum.enumValues)[number];

/** `notification_type` labels that only upgrade SQL adds. schema.ts's enum is
 * part of the fresh-install fingerprint, so it stays as it is and Drizzle
 * doesn't know these labels, but every install's database has them. Add a
 * label here in the same change as its `ALTER TYPE notification_type ADD VALUE`. */
export const UPGRADE_NOTIFICATION_TYPES = ['document_shared', 'document_comment', 'document_mention',
  'document_suggestion', 'document_access_request', 'document_suggestion_expired'] as const;

export type AnyNotificationType = NotificationType | (typeof UPGRADE_NOTIFICATION_TYPES)[number];

/** The notification subtype telling the asker that an agent's edit
 * suggestion expired (lib/document-suggestions.ts, which re-exports it).
 * Since B4 the notice is also a notification type of its own,
 * `document_suggestion_expired`; rows A5 wrote are `system` notifications
 * with this subtype. lib/attention.ts turns both into the same `document`
 * item. Defined here, not in document-suggestions.ts, so attention.ts doesn't
 * import that module, which imports attention.ts. */
export const EXPIRED_SUGGESTION_SUBTYPE = 'document_suggestion_expired';

/** The one sanctioned cast from a widened notification type to the stored
 * Drizzle type, for writing `notifications.type`. Every value is a real label
 * of the database enum. */
export function asStoredNotificationType(type: AnyNotificationType): NotificationType {
  return type as NotificationType;
}
