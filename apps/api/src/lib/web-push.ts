import webpush from 'web-push';
import {appIntegrationNotificationDeliveryCurrent} from './app-integration-notification-delivery.js';
import type {JobData} from '../workers/types.js';
import { and, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  attentionDeliveries,
  attentionItems,
  DEFAULT_NOTIFICATION_PREFERENCES,
  emailAccounts,
  emailNotificationEvents,
  messages,
  nativeMentionDeliveries,
  nativeReferenceStates,
  notifications,
  orgMembers,
  spaceMembers,
  spaces,
  threadReads,
  users,
  webPushSubscriptions,
  type UserNotificationPreferences,
} from '@deft/db/schema';
import { db } from './db.js';
import { env } from './env.js';
import { toPlainText } from './plain-text.js';
import { mentionSafeEnd } from './preview-cut.js';
import { wholeCharacterEnd } from '@deft/shared';
import type { MentionLabelResolver } from './mention-preview-text.js';
import { messagePreviewText, withoutMarkdown } from './message-preview-text.js';
import { revealPushSubscription } from './push-subscription.js';
import { isPhoneEndpoint, pushAgentFor } from './push-endpoint.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { queueWakeNotify } from './queue-wake-sql.js';
import { assertNotPaused } from './paused-start.js';
import { isDoNotDisturb } from './do-not-disturb.js';
import { isRoomEntry, parseRoomAlertId, roomAlertId, stillUnseen } from './room-notice-ids.js';

type AttentionItem = typeof attentionItems.$inferSelect;
export const PUSH_MAX_ATTEMPTS = 4;
// Give a queued alert the same hour from its due time as an ordinary push gets at the service.
const PUSH_TTL_SECONDS = 3600;

export function webPushConfigured() {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
}

if (webPushConfigured()) {
  webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
}

function normalizedPreferences(value: unknown): UserNotificationPreferences {
  const incoming = value && typeof value === 'object' ? value as Partial<UserNotificationPreferences> : {};
  return {
    keywords: Array.isArray(incoming.keywords) ? incoming.keywords.filter((entry): entry is string => typeof entry === 'string') : [],
    channels: { ...DEFAULT_NOTIFICATION_PREFERENCES.channels, ...(incoming.channels ?? {}) },
    push: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.push,
      ...(incoming.push ?? {}),
      quiet_hours: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.push.quiet_hours,
        ...(incoming.push?.quiet_hours ?? {}),
      },
    },
  };
}

/** An approval, as the push category and the hourly cap both recognise it. */
function isApprovalItem(item: Pick<AttentionItem, 'kind' | 'source_type'>) {
  return item.kind === 'approval' || item.source_type === 'agent_action';
}

function pushCategory(item: AttentionItem): keyof Omit<UserNotificationPreferences['push'], 'enabled' | 'quiet_hours'> | null {
  if (item.source_type === 'app_integration_source' || item.source_type === 'email' || item.kind === 'email_new_message') return 'email';
  if (isApprovalItem(item)) return 'approvals';
  if (item.source_type === 'task' || item.kind.startsWith('task') || item.kind === 'blocked') return 'tasks';
  if (item.source_type === 'calendar' || item.kind === 'reminder') return 'calendar';
  if (item.source_type === 'agent' || item.kind.startsWith('agent_')) return 'agents';
  // A mention in a document's body or a comment alerts like a chat mention, with the fixed body (no document text).
  if (item.kind === 'document_mention') return 'chat';
  if (item.source_type === 'message' || item.source_type === 'space' || ['mention', 'message', 'huddle_started'].includes(item.kind)) return 'chat';
  return null;
}

function localMinutes(date: Date, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
    return hour * 60 + minute;
  } catch {
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }
}

function parseClock(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour < 24 && minute < 60 ? hour * 60 + minute : null;
}

function inQuietHours(date: Date, timezone: string, start: string, end: string) {
  const startMinute = parseClock(start);
  const endMinute = parseClock(end);
  if (startMinute === null || endMinute === null || startMinute === endMinute) return false;
  const current = localMinutes(date, timezone);
  return startMinute < endMinute
    ? current >= startMinute && current < endMinute
    : current >= startMinute || current < endMinute;
}

/** Whether the person's quiet hours run now. */
export function isQuietNow(preferences: unknown, timezone: string | null, now: Date): boolean {
  const { quiet_hours: quiet } = normalizedPreferences(preferences).push;
  return quiet.enabled && inQuietHours(now, timezone ?? 'UTC', quiet.start, quiet.end);
}

function quietHoursDelay(now: Date, timezone: string, start: string, end: string) {
  if (!inQuietHours(now, timezone, start, end)) return 0;
  for (let minutes = 15; minutes <= 24 * 60; minutes += 15) {
    const candidate = new Date(now.getTime() + minutes * 60_000);
    if (!inQuietHours(candidate, timezone, start, end)) return candidate.getTime() - now.getTime();
  }
  return 24 * 60 * 60_000;
}

/**
 * How long a browser alert waits before it leaves, for every kind that waits
 * (a mention, an approval, an assigned task, anything high priority, all the
 * rest). Long enough that a message read on a computer, or the item handled,
 * in the meantime sends nothing (`readInChat`, the delivery's own checks);
 * quiet hours can still hold it longer.
 */
export const PUSH_WAIT_MS = 10_000;

function baseDelay(item: AttentionItem) {
  if (item.priority === 'critical') return 0;
  // Checked in the order it always was: a high-priority reminder waited, and waits PUSH_WAIT_MS.
  if (item.priority === 'high') return PUSH_WAIT_MS;
  if (item.kind === 'reminder' || item.kind === 'huddle_started') return 0;
  return PUSH_WAIT_MS;
}

/**
 * Once this many browser alerts have been sent to a person in the hour,
 * further ordinary alerts are dropped (marked rate_limited); their Inbox items
 * stay. Alerts that skipsHourlyCap spares still count toward it.
 */
export const PUSH_HOURLY_CAP = 8;

/**
 * Critical, high-priority and approval alerts are never dropped for the
 * hourly cap: with alerts leaving after PUSH_WAIT_MS, nearly every alert
 * counts toward it, and these are the ones a person must not miss.
 */
function skipsHourlyCap(item: AttentionItem) {
  return item.priority === 'critical' || item.priority === 'high' || isApprovalItem(item);
}

function preferenceAllows(item: AttentionItem, preferences: UserNotificationPreferences) {
  const category = pushCategory(item);
  return preferences.push.enabled && category !== null && preferences.push[category] === true;
}

export const webPushPolicy = {
  baseDelay,
  preferenceAllows,
  pushCategory,
  quietHoursDelay,
  skipsHourlyCap,
  failureStatus: (attempt: number) => attempt >= PUSH_MAX_ATTEMPTS ? 'failed' as const : 'queued' as const,
};

type RoomMessageOf = Partial<Pick<AttentionItem, 'dedupe_key' | 'source_id' | 'kind' | 'metadata'>>;

/**
 * Alerts with one tag take each other's place on the device, without a sound:
 * one per item, but one per message of a room, whose messages share an entry,
 * and one per call, with the tag the open page rings under (apps/web call-ring.ts).
 */
function alertTag(item: Pick<AttentionItem, 'id'> & RoomMessageOf): string {
  if (item.kind === 'huddle_started' && typeof item.metadata?.huddle_id === 'string') return `huddle-${item.metadata.huddle_id}`;
  return isRoomEntry(item) ? `deft-attention-${item.id}-${item.source_id}` : `deft-attention-${item.id}`;
}

/**
 * Generic push payload: the item's title and a fixed body, never the source's
 * content. A push leaves Deft through the browser vendor's push service and
 * is shown on a lock screen; it is used for every kind with no message, and
 * whenever a message preview cannot be shown safely (see
 * `attentionPushPayload`).
 */
export function safeAttentionPushPayload(item: Pick<AttentionItem, 'title' | 'link' | 'lane' | 'id'> & RoomMessageOf) {
  return JSON.stringify({
    title: item.title.slice(0, 120),
    body: 'Open Deft to review.',
    url: item.link ?? `/inbox?lane=${item.lane}`,
    attention_id: item.id,
    tag: alertTag(item),
  });
}

export const PUSH_PREVIEW_MAX_CHARS = 100;
const PUSH_NAME_MAX_CHARS = 60;
/** Web Push carries at most 4096 encrypted bytes; stay well inside it. */
export const PUSH_PAYLOAD_MAX_BYTES = 3000;

/** Plain text of a chat message for a lock screen: no HTML, mention tokens or common Markdown marks. */
export function pushPreviewText(content: string): string {
  // Bounded (an id is at most 256 characters), so a long run of openings is read in linear time.
  return withoutMarkdown(toPlainText(content).replace(/\[\[deft:[a-z_]{1,20}:[^\]]{0,300}\]\]/g, ' '));
}

/** `value` cut to at most `max` characters, ending in "…"; never inside a mention token (lib/preview-cut.ts). */
export function cutAlertText(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const kept = chars.slice(0, max - 1).join('');
  return `${value.slice(0, mentionSafeEnd(value, wholeCharacterEnd(value, kept.length))).trimEnd()}…`;
}

/**
 * A chat message's alert text for `reader`: plain text (HTML read once, then
 * Markdown marks taken out), with each mention (a token, the chat composer's
 * chip, an older `<@id|Name>`) written as the name the reader may be told, or
 * its kind. At most PUSH_PREVIEW_MAX_CHARS, cut as shown: a name is kept whole
 * or left out, never a bare "@" or half a name, and no character is split.
 */
export async function alertMessageText(
  reader: { orgId: string; userId: string }, content: string, resolve?: MentionLabelResolver,
): Promise<string> {
  // The same plain-text preview as Home's Unread card (lib/message-preview-text.ts).
  return messagePreviewText(reader, content, PUSH_PREVIEW_MAX_CHARS, resolve);
}

/** The body of a chat alert for a person who turned "Show message text in alerts" off. */
export const MESSAGE_TEXT_HIDDEN_BODY = 'New message';

/**
 * Sender (and room) title plus a short plain-text preview of a chat message,
 * or, with `withText: false`, the same title over a fixed body.
 */
export function messagePushPayload(
  item: Pick<AttentionItem, 'link' | 'lane' | 'id'> & RoomMessageOf,
  preview: { senderName: string; spaceName: string | null; content: string; text?: string },
  { withText = true }: { withText?: boolean } = {},
): string | null {
  const sender = cutAlertText(preview.senderName.replace(/\s+/g, ' ').trim(), PUSH_NAME_MAX_CHARS);
  // `text`, when given, is the alert text already made (alertMessageText); otherwise the content's own.
  const body = withText ? cutAlertText(preview.text ?? pushPreviewText(preview.content), PUSH_PREVIEW_MAX_CHARS) : MESSAGE_TEXT_HIDDEN_BODY;
  if (!sender || !body) return null;
  const space = preview.spaceName ? cutAlertText(preview.spaceName.replace(/\s+/g, ' ').trim(), PUSH_NAME_MAX_CHARS) : '';
  const payload = JSON.stringify({
    title: space ? `${sender} in #${space}` : sender,
    body,
    url: item.link ?? `/inbox?lane=${item.lane}`,
    attention_id: item.id,
    tag: alertTag(item),
  });
  return Buffer.byteLength(payload, 'utf8') <= PUSH_PAYLOAD_MAX_BYTES ? payload : null;
}

/**
 * The push payload for one delivery, built at the moment of sending.
 *
 * Only an item whose source is a chat message gets a sender-and-preview
 * payload: an ordinary chat item, or a native mention made in a chat message
 * (channel, direct message or thread reply; never a task, comment, wiki or
 * document mention). And only when, in one query, the message still
 * exists, is not deleted, and the recipient may read it under the Inbox's own
 * visibility rule for that item (`visibleAttentionCondition`) while an active
 * member of the workspace. What the item is and names is read just before, on
 * the same snapshot, so that query plans only the checks it needs
 * (readAttentionWithSourceTypes).
 * Everything else, and every doubtful case (a thread reply whose source is
 * the recipient's own message, a system sender, a private Defty turn), gets
 * the generic payload.
 *
 * The recipient's own "Show message text in alerts" is read with the text, on
 * the one snapshot taken by the short read just before, so the text and the
 * choice to show it are of one moment: off (or `messageText: false`), the
 * alert still names the sender and the room under the same checks, and carries
 * none of the message.
 */
export async function attentionPushPayload(item: AttentionItem, { messageText = true }: { messageText?: boolean } = {}): Promise<string> {
  const generic = safeAttentionPushPayload(item);
  if (!env.PUSH_MESSAGE_PREVIEWS_ENABLED || (item.source_type !== 'message' && item.source_type !== 'native_mention')) return generic;
  const sourceType = item.source_type === 'native_mention' ? 'native_mention' as const : 'message' as const;
  try {
    const { readAttentionWithSourceTypes, visibleAttentionCondition } = await import('./attention.js');
    const recipients = alias(users, 'recipient');
    const thisItem = and(
      eq(attentionItems.id, item.id),
      eq(attentionItems.org_id, item.org_id),
      eq(attentionItems.user_id, item.user_id),
      eq(attentionItems.source_type, sourceType),
    );
    const [row] = await readAttentionWithSourceTypes(thisItem, async (tx, scope) => scope.types.length === 0 ? [] : tx
      .select({
        recipient_preferences: recipients.notification_preferences,
        content: messages.content,
        metadata: messages.metadata,
        sender_id: messages.user_id,
        sender_name: users.name,
        sender_kind: users.kind,
        space_name: spaces.name,
        space_type: spaces.type,
      })
      .from(attentionItems)
      .innerJoin(messages, and(
        sourceType === 'message'
          // An alert of a room's message is about that message, also once the entry shows a later one of the room.
          ? isRoomEntry(item) ? sql`${messages.id} = ${item.source_id} AND ${messages.space_id} = ${attentionItems.metadata}->>'space_id'`
            : eq(messages.id, attentionItems.source_id)
          : sql`${messages.id} = ${nativeMentionMessageIdSql(item, sql`${attentionItems.source_id}`)}`,
        eq(messages.org_id, attentionItems.org_id),
      ))
      .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
      .innerJoin(users, eq(users.id, messages.user_id))
      .innerJoin(recipients, eq(recipients.id, attentionItems.user_id))
      .innerJoin(orgMembers, and(
        eq(orgMembers.org_id, attentionItems.org_id),
        eq(orgMembers.user_id, attentionItems.user_id),
        eq(orgMembers.is_active, true),
      ))
      .where(and(
        thisItem,
        eq(messages.is_deleted, false),
        visibleAttentionCondition(item.user_id, scope),
      ))
      .limit(1));
    if (!row || row.sender_id === item.user_id || row.sender_kind === 'system') return generic;
    const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata as Record<string, unknown> : {};
    if (metadata.schema_version === 'deft.private_defty_message.v1') return generic;
    const named = row.space_type === 'public' || row.space_type === 'private';
    const withText = messageText && normalizedPreferences(row.recipient_preferences).push.message_previews !== false;
    return messagePushPayload(item, {
      senderName: row.sender_name,
      spaceName: named ? row.space_name : null,
      content: row.content,
      // The mentions named for the recipient, as the Inbox shows them, cut as shown.
      text: withText ? await alertMessageText({ orgId: item.org_id, userId: item.user_id }, row.content) : undefined,
    }, { withText }) ?? generic;
  } catch {
    return generic;
  }
}

/**
 * The id of the chat message a native mention item was made in: the source of
 * delivery `deliveryId` (the item's source id), when that source is a message
 * and the delivery is to the item's owner. NULL for a task, comment, wiki or
 * document mention.
 */
function nativeMentionMessageIdSql(item: Pick<AttentionItem, 'org_id' | 'user_id'>, deliveryId: SQL): SQL {
  return sql`(SELECT ${nativeReferenceStates.source_id} FROM ${nativeMentionDeliveries}
      JOIN ${nativeReferenceStates} ON ${nativeReferenceStates.id} = ${nativeMentionDeliveries.source_state_id}
        AND ${nativeReferenceStates.org_id} = ${nativeMentionDeliveries.org_id}
      WHERE ${nativeMentionDeliveries.id} = ${deliveryId} AND ${nativeMentionDeliveries.org_id} = ${item.org_id}
        AND ${nativeMentionDeliveries.recipient_user_id} = ${item.user_id}
        AND ${nativeReferenceStates.source_kind} = 'message')`;
}

/**
 * When the message was posted, or last edited since an edit can name another person, and whether the person has read it in chat.
 * For a message in a room (a channel or a direct message), the room's
 * read marker is at or after it; for a thread reply, the thread's read marker
 * is. Reading a channel never counts for a reply in one of its threads, and
 * a message marked unread again is unread. An item about anything other than
 * a chat message, or one whose message cannot be found, is not read.
 *
 * Checked just before a delayed push leaves, so a message read on a computer
 * in the meantime does not reach the phone too. The Inbox item is untouched.
 */
async function chatMessageState(item: Pick<AttentionItem, 'org_id' | 'user_id' | 'source_type' | 'source_id'>) {
  let messageId: SQL;
  if (item.source_type === 'message') messageId = sql`${item.source_id}`;
  else if (item.source_type === 'native_mention') messageId = nativeMentionMessageIdSql(item, sql`${item.source_id}`);
  else return;
  const [message] = await db.select({
    posted: messages.created_at, edited: messages.edited_at,
    // Drizzle drops column qualifiers in a single-table select. Keep the outer message explicit.
    read: sql<boolean>`CASE WHEN messages.parent_id IS NULL
      THEN EXISTS (SELECT 1 FROM ${spaceMembers} WHERE ${spaceMembers.space_id} = messages.space_id
        AND ${spaceMembers.user_id} = ${item.user_id} AND ${spaceMembers.last_read_at} >= messages.created_at)
      ELSE EXISTS (SELECT 1 FROM ${threadReads} WHERE ${threadReads.parent_message_id} = messages.parent_id
        AND ${threadReads.user_id} = ${item.user_id} AND ${threadReads.last_read_at} >= messages.created_at) END`,
  }).from(messages).where(and(eq(messages.org_id, item.org_id), sql`${messages.id} = ${messageId}`)).limit(1);
  return message;
}

export async function readInChat(item: Pick<AttentionItem, 'org_id' | 'user_id' | 'source_type' | 'source_id'>): Promise<boolean> {
  return (await chatMessageState(item))?.read ?? false;
}

/**
 * True when the notification behind this Inbox item was shown as an in-app pop-up in a tab that was visible and
 * focused (POST /api/notifications/:id/shown, 169). Checked just before a delayed push leaves, so the person who
 * just saw it in the app is not alerted again in the browser or on the phone, as `readInChat` does for a message
 * already read. Every kind that pops up waits PUSH_WAIT_MS first (only critical items leave at once, and huddles
 * have their own pop-up). A later notification merged into the same item is its own, not yet shown.
 *
 * The notification behind an item: a native mention's notice is stored under its delivery's id, which is the
 * item's source (lib/native-mentions.ts); every other item names its notification in its metadata.
 */
export async function shownInApp(item: Pick<AttentionItem, 'org_id' | 'user_id' | 'metadata' | 'source_type' | 'source_id'>): Promise<boolean> {
  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata as Record<string, unknown> : {};
  const notificationId = item.source_type === 'native_mention' ? item.source_id : metadata.legacy_notification_id;
  if (typeof notificationId !== 'string' || !notificationId) return false;
  const alert = parseRoomAlertId(notificationId);
  const [shown] = await db.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.id, alert?.noticeId ?? notificationId),
    eq(notifications.org_id, item.org_id),
    eq(notifications.user_id, item.user_id),
    alert ? sql`(${notifications.metadata}->'shown_messages'->>${alert.messageId}) IS NOT NULL`
      : sql`(${notifications.metadata}->>'shown_in_app_at') IS NOT NULL`,
  )).limit(1);
  return Boolean(shown);
}

/** A queued email push is suppressed if its exact owner event or account
 * authority revision was revoked, paused, or replaced after projection. */
export async function emailNotificationPushStillCurrent(item: Pick<AttentionItem,
  'org_id' | 'user_id' | 'source_type' | 'source_id' | 'metadata'>,
  executor: Pick<typeof db, 'select'> = db,
) {
  if (item.source_type !== 'email' || !item.metadata || typeof item.metadata !== 'object' || Array.isArray(item.metadata)) return false;
  const metadata = item.metadata as Record<string, unknown>;
  const accountId = metadata.account_id, notificationId = metadata.notification_id;
  const notificationRevision = metadata.notification_revision, authorityRevision = metadata.authority_revision;
  if (typeof accountId !== 'string' || !accountId || typeof notificationId !== 'string'
    || !Number.isSafeInteger(notificationRevision) || (notificationRevision as number) < 1
    || !Number.isSafeInteger(authorityRevision) || (authorityRevision as number) < 1) return false;
  const [current] = await executor.select({ notification_id: emailNotificationEvents.notification_id }).from(emailNotificationEvents)
    .innerJoin(emailAccounts, and(
      eq(emailAccounts.org_id, emailNotificationEvents.org_id),
      eq(emailAccounts.owner_user_id, emailNotificationEvents.owner_user_id),
      eq(emailAccounts.account_id, emailNotificationEvents.account_id),
      eq(emailAccounts.state, 'active'),
      eq(emailAccounts.authority_revision, emailNotificationEvents.authority_revision),
    ))
    .innerJoin(orgMembers, and(
      eq(orgMembers.org_id, emailNotificationEvents.org_id),
      eq(orgMembers.user_id, emailNotificationEvents.owner_user_id),
      eq(orgMembers.is_active, true),
    ))
    .where(and(
      eq(emailNotificationEvents.org_id, item.org_id),
      eq(emailNotificationEvents.owner_user_id, item.user_id),
      eq(emailNotificationEvents.account_id, accountId),
      eq(emailNotificationEvents.notification_id, notificationId),
      eq(emailNotificationEvents.logical_message_id, item.source_id),
      eq(emailNotificationEvents.revision, notificationRevision as number),
      eq(emailNotificationEvents.authority_revision, authorityRevision as number),
      eq(emailNotificationEvents.state, 'projected'),
    )).limit(1);
  return Boolean(current);
}

export async function scheduleAttentionDelivery(item: AttentionItem) {
  if (!webPushConfigured() || item.state !== 'open_unseen' || item.priority === 'low') return null;
  const [user] = await db
    .select({ preferences: users.notification_preferences, timezone: users.timezone })
    .from(users)
    .where(eq(users.id, item.user_id))
    .limit(1);
  if (!user) return null;
  const preferences = normalizedPreferences(user.preferences);
  if (!preferenceAllows(item, preferences)) return null;
  const [subscriptionCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(webPushSubscriptions)
    .where(and(
      eq(webPushSubscriptions.org_id, item.org_id),
      eq(webPushSubscriptions.user_id, item.user_id),
      eq(webPushSubscriptions.is_active, true),
    ));
  if (Number(subscriptionCount?.count ?? 0) === 0) return null;

  const now = new Date();
  const quietDelay = preferences.push.quiet_hours.enabled && item.priority !== 'critical'
    ? quietHoursDelay(
        now,
        user.timezone ?? 'UTC',
        preferences.push.quiet_hours.start,
        preferences.push.quiet_hours.end,
      )
    : 0;
  const delay = Math.max(baseDelay(item), quietDelay);
  const [delivery] = await db
    .insert(attentionDeliveries)
    .values({
      org_id: item.org_id,
      attention_item_id: item.id,
      user_id: item.user_id,
      channel: 'web_push',
      status: 'queued',
      delivery_version: item.version,
      next_attempt_at: new Date(now.getTime() + delay),
    })
    .onConflictDoNothing()
    .returning();
  if (!delivery) return null;
  await enqueue(
    QUEUE_NAMES.SCHEDULED_JOBS,
    'attention-delivery',
    { delivery_id: delivery.id },
    { delay, maxAttempts: PUSH_MAX_ATTEMPTS, orgId: delivery.org_id },
  );
  return delivery;
}

/** With `roomMessageId`, the alerts of that message of a room, whose id each delivery carries: one per person, whatever is on the entry since. */
export async function scheduleAttentionDeliveries(items: AttentionItem[], { roomMessageId }: { roomMessageId?: string } = {}) {
  if (!webPushConfigured()) return [];
  const candidates = items.filter((item) => item.state === 'open_unseen' && item.priority !== 'low');
  if (candidates.length === 0) return [];

  const userIds = Array.from(new Set(candidates.map((item) => item.user_id)));
  const userRows = await db
    .select({ id: users.id, preferences: users.notification_preferences, timezone: users.timezone })
    .from(users)
    .where(inArray(users.id, userIds));
  const userById = new Map(userRows.map((user) => [user.id, user]));
  const preferenceByUser = new Map(userRows.map((user) => [user.id, normalizedPreferences(user.preferences)]));
  const preferenceAllowed = candidates.filter((item) => {
    const preferences = preferenceByUser.get(item.user_id);
    return preferences ? preferenceAllows(item, preferences) : false;
  });
  if (preferenceAllowed.length === 0) return [];

  const orgIds = Array.from(new Set(preferenceAllowed.map((item) => item.org_id)));
  const subscribedRows = await db
    .select({ org_id: webPushSubscriptions.org_id, user_id: webPushSubscriptions.user_id })
    .from(webPushSubscriptions)
    .where(and(
      inArray(webPushSubscriptions.org_id, orgIds),
      inArray(webPushSubscriptions.user_id, Array.from(new Set(preferenceAllowed.map((item) => item.user_id)))),
      eq(webPushSubscriptions.is_active, true),
    ));
  const subscribed = new Set(subscribedRows.map((row) => `${row.org_id}\u0000${row.user_id}`));
  const now = new Date();
  const deliveryValues = preferenceAllowed.flatMap((item) => {
    if (!subscribed.has(`${item.org_id}\u0000${item.user_id}`)) return [];
    const user = userById.get(item.user_id);
    const preferences = preferenceByUser.get(item.user_id)!;
    const quietDelay = preferences.push.quiet_hours.enabled && item.priority !== 'critical'
      ? quietHoursDelay(
          now,
          user?.timezone ?? 'UTC',
          preferences.push.quiet_hours.start,
          preferences.push.quiet_hours.end,
        )
      : 0;
    const delay = Math.max(baseDelay(item), quietDelay);
    return [{
      ...(roomMessageId ? { id: roomAlertId(String(item.metadata.legacy_notification_id), roomMessageId) } : {}),
      org_id: item.org_id,
      attention_item_id: item.id,
      user_id: item.user_id,
      channel: 'web_push',
      status: 'queued',
      delivery_version: item.version,
      next_attempt_at: new Date(now.getTime() + delay),
      delay,
    }];
  });
  if (deliveryValues.length === 0) return [];

  const delayByItem = new Map(deliveryValues.map((value) => [value.attention_item_id, value.delay]));
  // Saved together: a delivery without its job would never be sent, nor queued again.
  return db.transaction(async (tx) => {
    const deliveries = await tx
      .insert(attentionDeliveries)
      .values(deliveryValues.map(({ delay: _delay, ...value }) => value))
      .onConflictDoNothing()
      .returning();
    if (deliveries.length === 0) return deliveries;
    // Batched INSERT (<=500 rows per statement) with org_id and one wake notification for the earliest run_at.
    for (let i = 0; i < deliveries.length; i += 500) {
      const batch = deliveries.slice(i, i + 500);
      const jobValueRows = batch.map((delivery) => {
        const delay = Math.max(0, delayByItem.get(delivery.attention_item_id) ?? 0);
        return sql`(${crypto.randomUUID()}, ${delivery.org_id}, ${QUEUE_NAMES.SCHEDULED_JOBS}, 'attention-delivery', ${JSON.stringify({ delivery_id: delivery.id })}::jsonb, 'pending', ${PUSH_MAX_ATTEMPTS}, now() + (${delay} * interval '1 millisecond'), NULL)`;
      });
      await tx.execute(sql`
        WITH queued AS (
          INSERT INTO job_queue (
            id, org_id, queue, name, data, status, max_attempts, run_at, dedupe_key
          ) VALUES ${sql.join(jobValueRows, sql`, `)}
          ON CONFLICT DO NOTHING
          RETURNING queue, run_at
        ), earliest AS (
          SELECT queue, min(run_at) AS run_at FROM queued GROUP BY queue
        )
        SELECT ${queueWakeNotify(sql`earliest.queue`, sql`earliest.run_at`)} AS woke FROM earliest
      `);
    }
    return deliveries;
  });
}

/** A room's entry as it was for one of its messages, with that message's own title and link; null once the message is gone. */
async function roomMessageItem(item: AttentionItem, messageId: string): Promise<AttentionItem | null> {
  const { storedRoomNoticeText } = await import('./room-notice-text.js');
  const spaceId = item.metadata.space_id;
  const text = typeof spaceId === 'string' ? await storedRoomNoticeText({ orgId: item.org_id, spaceId, messageId }) : null;
  return text && {
    ...item, source_id: messageId, title: text.title, body: text.body, link: text.link,
    metadata: { ...item.metadata, ...text.metadata, legacy_notification_id: roomAlertId(parseRoomAlertId(String(item.metadata.legacy_notification_id))?.noticeId ?? String(item.metadata.legacy_notification_id), messageId) },
  };
}

/** Asked right before a message leaves: the browser may have signed out since the list was read. */
async function stillSubscribed(listed: typeof webPushSubscriptions.$inferSelect): Promise<boolean> {
  const [row] = await db.select({ id: webPushSubscriptions.id }).from(webPushSubscriptions).where(and(
    eq(webPushSubscriptions.id, listed.id),
    eq(webPushSubscriptions.org_id, listed.org_id),
    eq(webPushSubscriptions.user_id, listed.user_id),
    eq(webPushSubscriptions.endpoint_hash, listed.endpoint_hash),
    eq(webPushSubscriptions.is_active, true),
  )).limit(1);
  return Boolean(row);
}

export async function sendAttentionDelivery(deliveryId: string, options: { attempt?: number; job?: JobData } = {}) {
  assertNotPaused('web push');
  if (!webPushConfigured()) throw new Error('Web Push is not configured');
  const [row] = await db
    .select({
      delivery: attentionDeliveries,
      item: attentionItems,
      preferences: users.notification_preferences,
      statusText: users.status_text,
      statusExpiresAt: users.status_expires_at,
    })
    .from(attentionDeliveries)
    .innerJoin(attentionItems, eq(attentionItems.id, attentionDeliveries.attention_item_id))
    .innerJoin(users, eq(users.id, attentionDeliveries.user_id))
    .where(eq(attentionDeliveries.id, deliveryId))
    .limit(1);
  if (!row) return { skipped: true, reason: 'missing' };
  if (row.delivery.status !== 'queued') return { skipped: true, reason: row.delivery.status };
  // A room's message: the entry may show a later one by now, which has an alert of its own.
  const roomMessage = isRoomEntry(row.item) ? parseRoomAlertId(row.delivery.id) : null;
  if (roomMessage ? !stillUnseen(row.item, row.delivery.delivery_version)
    : row.item.version !== row.delivery.delivery_version || row.item.state !== 'open_unseen') {
    await db.update(attentionDeliveries).set({ status: 'superseded', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'superseded' };
  }
  const due = row.delivery.next_attempt_at ?? row.delivery.created_at;
  const overdue = Math.max(0, Date.now() - due.getTime());
  if (overdue > PUSH_TTL_SECONDS * 1000) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'too_old' };
  }
  const { attentionItemStillVisible, filterVisibleAttentionItems } = await import('./attention.js');
  // Whether the person may still see it: for a room's message, the entry as it is now and the message itself.
  const stillVisible = async () => roomMessage
    ? await attentionItemStillVisible({ ...row.item, version: undefined }) && await roomMessageItem(row.item, roomMessage.messageId) !== null
    : attentionItemStillVisible(row.item);
  if (roomMessage) row.item = await roomMessageItem(row.item, roomMessage.messageId) ?? row.item;
  if (roomMessage ? !await stillVisible() : (await filterVisibleAttentionItems(row.item.user_id, [row.item])).length === 0) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'source_access_revoked' };
  }
  if (!preferenceAllows(row.item, normalizedPreferences(row.preferences))) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'preference' };
  }
  // Do Not Disturb when the alert would leave holds it; the Inbox item stays (do-not-disturb.ts).
  if (row.item.priority !== 'critical' && isDoNotDisturb(row.statusText, row.statusExpiresAt)) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'do_not_disturb' };
  }
  if (row.item.source_type === 'email' && !(await emailNotificationPushStillCurrent(row.item))) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'email_authority_revoked' };
  }

  if (!(await appIntegrationNotificationDeliveryCurrent(row.item, options.job))) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'app_authority_revoked' };
  }
  if (await shownInApp(row.item)) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'shown_in_app' };
  }
  // Count time before queuing and after the push was due, leaving out the scheduled wait.
  const message = await chatMessageState(row.item);
  if (message && row.delivery.created_at.getTime() - (message.edited ?? message.posted).getTime() + overdue > PUSH_TTL_SECONDS * 1000) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'too_old' };
  }
  if (message?.read) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'read_in_chat' };
  }
  const oneHourAgo = new Date(Date.now() - 60 * 60_000);
  const [sameItem] = await db
    .select({ id: attentionDeliveries.id })
    .from(attentionDeliveries)
    .where(and(
      eq(attentionDeliveries.attention_item_id, row.item.id),
      eq(attentionDeliveries.status, 'sent'),
      gte(attentionDeliveries.sent_at, oneHourAgo),
    ))
    .orderBy(desc(attentionDeliveries.sent_at))
    .limit(1);
  const [recentDeliveryCount] = await db
    .select({ sentCount: sql<number>`count(*)::int` })
    .from(attentionDeliveries)
    .where(and(
      eq(attentionDeliveries.user_id, row.item.user_id),
      eq(attentionDeliveries.status, 'sent'),
      gte(attentionDeliveries.sent_at, oneHourAgo),
    ));
  // A second alert for the same item within the hour is dropped unless critical (a room's messages share an item, and each alerts); the hourly cap spares skipsHourlyCap.
  const overCap = !skipsHourlyCap(row.item) && Number(recentDeliveryCount?.sentCount ?? 0) >= PUSH_HOURLY_CAP;
  if (((sameItem && !isRoomEntry(row.item)) || overCap) && row.item.priority !== 'critical') {
    await db.update(attentionDeliveries).set({ status: 'rate_limited', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'rate_limited' };
  }

  const subscriptions = await db
    .select()
    .from(webPushSubscriptions)
    .where(and(
      eq(webPushSubscriptions.org_id, row.item.org_id),
      eq(webPushSubscriptions.user_id, row.item.user_id),
      eq(webPushSubscriptions.is_active, true),
    ));
  if (subscriptions.length === 0) {
    await db.update(attentionDeliveries).set({ status: 'no_devices', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'no_devices' };
  }

  let sent = 0;
  let ended = false;
  let suppressedReason: 'source_access_revoked' | 'read_in_chat' | 'shown_in_app' | undefined;
  const failures: string[] = [];
  for (const subscription of subscriptions) {
    let phone = false;
    try {
      const revealed = revealPushSubscription(subscription);
      phone = isPhoneEndpoint(revealed.endpoint);
      // Checked and pinned on every send: a stored endpoint that now
      // resolves to an internal address is never contacted.
      const agent = await pushAgentFor(revealed.endpoint);
      if (!(await appIntegrationNotificationDeliveryCurrent(row.item, options.job))) return { skipped: true, reason: 'app_authority_revoked' };
      if (!(await stillVisible())) { suppressedReason = 'source_access_revoked'; break; }
      // Read on the computer while this device's address was being checked: nothing more leaves.
      if (await readInChat(row.item)) { suppressedReason = 'read_in_chat'; break; }
      // Built for each device right before it leaves; the text setting is read with the message itself.
      const payload = await attentionPushPayload(row.item);
      if (await shownInApp(row.item)) { suppressedReason = 'shown_in_app'; break; }
      if (!(await stillSubscribed(subscription))) { ended = true; continue; }
      await sendToDevice(revealed, payload, row.item.priority === 'critical' ? 300 : PUSH_TTL_SECONDS, agent);
      sent += 1;
      await db.update(webPushSubscriptions).set({ failure_count: 0, last_used_at: new Date(), updated_at: new Date() }).where(eq(webPushSubscriptions.id, subscription.id));
    } catch (error) {
      const statusCode = typeof error === 'object' && error && 'statusCode' in error ? Number((error as { statusCode?: unknown }).statusCode) : null;
      if ((statusCode === 404 || statusCode === 410) && phone) {
        // Kept, switched off: the phone makes a new one by itself, unless its person removed it (`/api/push/status`).
        // Not when it has done so already, in this same row, while the old address was being tried.
        await db.update(webPushSubscriptions).set({ is_active: false, updated_at: new Date() })
          .where(and(eq(webPushSubscriptions.id, subscription.id), eq(webPushSubscriptions.endpoint_hash, subscription.endpoint_hash)));
      } else if (statusCode === 404 || statusCode === 410) {
        await db.delete(webPushSubscriptions).where(eq(webPushSubscriptions.id, subscription.id));
      } else {
        failures.push(error instanceof Error ? error.message : String(error));
        await db.update(webPushSubscriptions).set({ failure_count: sql`${webPushSubscriptions.failure_count} + 1`, updated_at: new Date() }).where(eq(webPushSubscriptions.id, subscription.id));
      }
    }
  }

  if (suppressedReason && sent === 0) {
    await db.update(attentionDeliveries).set({ status: 'suppressed', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: suppressedReason };
  }
  if (ended && sent === 0 && failures.length === 0) {
    await db.update(attentionDeliveries).set({ status: 'no_devices', updated_at: new Date() }).where(eq(attentionDeliveries.id, deliveryId));
    return { skipped: true, reason: 'no_devices' };
  }
  const now = new Date();
  const failedWithoutDelivery = sent === 0 && failures.length > 0;
  const failureStatus = webPushPolicy.failureStatus(options.attempt ?? row.delivery.attempt_count + 1);
  await db.update(attentionDeliveries).set({
    status: sent > 0 ? 'sent' : failedWithoutDelivery ? failureStatus : 'failed',
    attempt_count: sql`${attentionDeliveries.attempt_count} + 1`,
    sent_at: sent > 0 ? now : null,
    last_error: failures.length > 0 ? failures.join('; ').slice(0, 1000) : null,
    updated_at: now,
  }).where(eq(attentionDeliveries.id, deliveryId));
  if (failedWithoutDelivery && failureStatus === 'queued') throw new Error(failures.join('; '));
  return { sent, failed: failures.length };
}

/** How long one device's push service may take to answer in full. */
export const pushSendLimit = { ms: 15_000 };

/** One push to one device. web-push waits for the whole answer with no limit of its own, so the limit is here. */
async function sendToDevice(
  { endpoint, p256dh, auth }: { endpoint: string; p256dh: string; auth: string }, payload: string, ttl: number,
  agent: Awaited<ReturnType<typeof pushAgentFor>>,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      webpush.sendNotification({ endpoint, keys: { p256dh, auth } }, payload, { TTL: ttl, agent }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The push service did not answer in time'));
          agent.destroy();
        }, pushSendLimit.ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function sendPushTest(params: { orgId: string; userId: string }) {
  assertNotPaused('web push');
  if (!webPushConfigured()) return { sent: 0, configured: false };
  const subscriptions = await db.select().from(webPushSubscriptions).where(and(
    eq(webPushSubscriptions.org_id, params.orgId),
    eq(webPushSubscriptions.user_id, params.userId),
    eq(webPushSubscriptions.is_active, true),
  ));
  let sent = 0;
  for (const subscription of subscriptions) {
    try {
      const revealed = revealPushSubscription(subscription);
      const agent = await pushAgentFor(revealed.endpoint);
      if (!(await stillSubscribed(subscription))) continue;
      await sendToDevice(revealed, JSON.stringify({
        title: 'Deft notifications are ready',
        body: 'This device can receive time-sensitive work alerts.',
        url: '/settings/profile',
        tag: 'deft-push-test',
      }), 60, agent);
      sent += 1;
    } catch {
      // The normal delivery worker records and retries operational failures.
    }
  }
  return { sent, configured: true };
}
