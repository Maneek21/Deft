import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { clips, messages, messageVersions, notifications, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { getOnlineUserIds, getUserStatus } from '../socket.js';
import { syncNotificationsToAttention } from './attention.js';
import { broadcastMentionRecipients, mayBroadcast } from './chat-broadcast.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { logCapacityProfile } from './log-metadata.js';
import { resolveMentionedUserIds } from './defty-wake.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { notifyKeywordWatchers } from './keyword-alerts.js';
import { parseBroadcast } from './mentions.js';
import { plainMentionMarkers, refreshMessageNoticeText } from './message-notice-edit.js';
import { emitVisibleNotices, emitVisibleNotifications } from './notification-delivery.js';
import { allowedNotifications, createNotificationIfAllowed, createNotificationsIfAllowed } from './notification-policy.js';
import { storedMessagePreview } from './preview-cut.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { REPLY_NOTIFICATION_TITLE_SUFFIX } from './reply-notification-text.js';
import { roomAlertId, roomNoticeId } from './room-notice-ids.js';
import { roomNoticeText } from './room-notice-text.js';
import { putOnRoomEntries, settleAfterMessage } from './room-notices.js';
import { notifyThreadRepliers } from './thread-reply-notifications.js';

export const MESSAGE_ALERTS_JOB = 'message-alerts';

/**
 * What the post decided and the message row does not say. The message's words
 * are not here: they are read from the message when the job runs.
 */
export type MessageAlertsJob = {
  orgId: string;
  spaceId: string;
  messageId: string;
  /** The people the message names, directly or through a group, as it was posted. */
  mentionedUserIds: string[];
  /** Those told by the native mention publication instead (native-mentions.ts). */
  nativeRecipientIds: string[];
  /** @all, @here and @channel in it are plain text: such a job never has `broadcast`. */
  plainBroadcasts?: true;
  /** An @all or @here at the top level (a reply tells its thread only) from someone who could broadcast when it was posted. */
  broadcast?: boolean;
  /** For an @here at the top level: who was online when it was posted. */
  onlineUserIds?: string[];
};

/**
 * Queues the notices of a new chat message in the message's own transaction,
 * so a saved message always has them. Sent by sendMessageAlerts.
 */
export async function enqueueMessageAlerts(tx: CoreDatabaseTransaction, input: Omit<MessageAlertsJob, 'broadcast' | 'onlineUserIds'> & { senderId: string; content: string; parentId: string | null }): Promise<void> {
  const { senderId, content, parentId, ...data } = input;
  const { here, all } = data.plainBroadcasts ? { here: false, all: false } : parseBroadcast(content);
  const job: MessageAlertsJob = {
    ...data,
    ...((here || all) && !parentId ? { broadcast: await mayBroadcast(input.orgId, senderId, tx) } : {}),
    ...(here && !all && !parentId ? { onlineUserIds: getOnlineUserIds(input.orgId).filter((id) => getUserStatus(input.orgId, id) === 'online') } : {}),
  };
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, MESSAGE_ALERTS_JOB, job, {
    executor: tx, orgId: input.orgId, dedupeKey: `${MESSAGE_ALERTS_JOB}:${input.messageId}`, maxAttempts: 8,
  });
}

/**
 * Posts whose live event is still on its way in this process. The job can be
 * claimed the moment the message commits; it waits for the event, so nobody
 * hears about a message before the room shows it.
 */
const announcing = new Map<string, Promise<void>>();
const ANNOUNCE_WAIT_MS = 5_000;

/** Call when the message is inserted; call the answer once its live event is out, or the post failed. */
export function announcingMessage(messageId: string): () => void {
  let done = () => {};
  const announced = new Promise<void>((resolve) => { done = resolve; });
  announcing.set(messageId, announced);
  return () => { announcing.delete(messageId); done(); };
}

async function messageAnnounced(messageId: string): Promise<void> {
  const announced = announcing.get(messageId);
  if (!announced) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([announced, new Promise<void>((resolve) => { timer = setTimeout(resolve, ANNOUNCE_WAIT_MS); })]);
  clearTimeout(timer);
}

/**
 * The one notice a person gets about a new message, whichever rule tells them:
 * always the same id, so a job that runs again tells nobody twice.
 */
export function messageAlertId(messageId: string, userId: string): string {
  const hex = createHash('sha256').update(`${MESSAGE_ALERTS_JOB}\u0000${messageId}\u0000${userId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const lastInRoom = new Map<string, Promise<void>>();

/** One message of a room at a time, in the order claimed: two quick messages are told of in the order they were posted. */
async function inRoomOrder(spaceId: string, run: () => Promise<void>): Promise<void> {
  const earlier = lastInRoom.get(spaceId) ?? Promise.resolve();
  const mine = earlier.then(run, run);
  lastInRoom.set(spaceId, mine);
  try { await mine; } finally { if (lastInRoom.get(spaceId) === mine) lastInRoom.delete(spaceId); }
}

/** The message as it is now; none when it, or the voice message it shows, was deleted meanwhile. */
async function readMessage(orgId: string, spaceId: string, messageId: string) {
  const [message] = await db.select({
    parent_id: messages.parent_id, content: messages.content, edited_at: messages.edited_at,
    sender_id: messages.user_id, sender_name: users.name,
    space_type: spaces.type, space_name: spaces.name,
  }).from(messages)
    .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
    .leftJoin(users, eq(users.id, messages.user_id))
    .where(and(eq(messages.id, messageId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId), eq(messages.is_deleted, false),
      sql`NOT EXISTS (SELECT 1 FROM ${clips} WHERE ${clips.id} = ${messages.metadata}->>'clip_id' AND ${clips.is_deleted} = true)`)).limit(1);
  return message;
}

/**
 * Tells people about a new chat message: those it mentions, a reply's thread,
 * keyword watchers and the room. Everyone is checked as they are now: only a
 * person in the room (createNotificationIfAllowed) who may read the message
 * (emitVisibleNotifications, syncNotificationsToAttention) hears of it, and
 * nobody hears of one deleted meanwhile.
 *
 * Safe to run again: messageAlertId. A step that fails does not stop the
 * others; the job then fails, and its next attempt tells whoever is left. A
 * person has one notice of a message, so nobody gets a lesser one in place of
 * one that could not be made or decided: they wait for the next attempt.
 */
export async function sendMessageAlerts(job: MessageAlertsJob, options: { retry?: boolean } = {}): Promise<void> {
  await inRoomOrder(job.spaceId, async () => {
    // Within the room's turn: a later message whose live event is out already waits for this one.
    await messageAnnounced(job.messageId);
    await alertPeople(job, options.retry === true);
  });
}

async function alertPeople(job: MessageAlertsJob, retry: boolean): Promise<void> {
  const { orgId, spaceId, messageId, mentionedUserIds, nativeRecipientIds } = job;
  const message = await readMessage(orgId, spaceId, messageId);
  if (!message) return;
  const { parent_id: parentId, sender_id: senderId } = message;
  const senderName = message.sender_name ?? 'Someone';
  const space = { type: message.space_type, name: message.space_name };
  // Whom the message tells follows its words as posted; what a notice shows of it, its words now.
  const edited = message.edited_at !== null;
  const posted = edited ? await postedContent(messageId) ?? message.content : message.content;
  const body = storedMessagePreview(edited ? plainMentionMarkers(message.content) : message.content) || null;
  const noticeId = (userId: string) => messageAlertId(messageId, userId);
  const link = `/chat?space=${encodeURIComponent(spaceId)}&message=${encodeURIComponent(messageId)}`;
  let failed = false;

  const [parent] = parentId ? await db.select({ user_id: messages.user_id }).from(messages)
    .where(and(eq(messages.id, parentId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId))).limit(1) : [];
  // Whoever came to the room after the message, or has no active membership of the workspace, is not told.
  const notToTell = sql<boolean>`(${orgMembers.is_active} IS DISTINCT FROM true
    OR COALESCE(${spaceMembers.joined_at} > (SELECT posted.created_at FROM ${messages} posted
      WHERE posted.id = ${messageId} AND posted.org_id = ${orgId}), false))`;
  const members = await db.select({ user_id: spaceMembers.user_id, left_out: notToTell }).from(spaceMembers)
    .leftJoin(orgMembers, and(eq(orgMembers.user_id, spaceMembers.user_id), eq(orgMembers.org_id, orgId)))
    // The whole room only for a message that tells the whole room.
    .where(and(eq(spaceMembers.space_id, spaceId), parentId ? notToTell : undefined));
  const nobody = [senderId, ...members.filter((member) => member.left_out).map((member) => member.user_id)];

  const mentionNotices: Array<typeof notifications.$inferSelect> = [];
  for (const userId of mentionedUserIds) {
    // The native publication owns the notice of a native mention.
    if (nobody.includes(userId) || nativeRecipientIds.includes(userId)) continue;
    try {
      const notice = await createNotificationIfAllowed({
        id: noticeId(userId), org_id: orgId, user_id: userId, type: 'mention',
        title: `${senderName} mentioned you`, body, link,
      }, { channel: 'chat', spaceId, isMention: true, onConflictDoNothing: true });
      if (notice) mentionNotices.push(notice);
    } catch { failed = true; console.error('[message-alerts] a mention notice could not be made'); }
  }
  await emitVisibleNotifications(mentionNotices).catch(() => console.error('[message-alerts] mention notices could not be shown live'));

  // A top-level @all / @here from a full member, then and now, reaches its people as a mention
  // (the room notice below). A keyword watcher it matches gets the keyword
  // alert instead, which is also a mention: nobody gets two notices. Null: not known in this attempt.
  const online = new Set(job.onlineUserIds);
  const promoted = parentId || !job.broadcast ? new Set<string>() : await broadcastMentionRecipients(orgId, spaceId, senderId, posted,
    (_org, userId) => online.has(userId) ? 'online' : 'offline')
    .catch(() => { failed = true; console.error('[message-alerts] the people of a broadcast could not be read'); return null; });

  // Keyword alerts, after the mentions: whoever a keyword matched is left out
  // of the thread and room notices below, so each person gets one alert. Null: not known in this attempt.
  const keywordMatched = await notifyKeywordWatchers({
    orgId, spaceId, space, messageId, parentId, senderName, content: posted, body, noticeId,
    // A reply's parent author has their own notice.
    excludeUserIds: [...nobody, ...mentionedUserIds, ...nativeRecipientIds, ...(parent ? [parent.user_id] : [])],
    onFailure: () => { failed = true; console.error('[message-alerts] a keyword alert could not be made'); },
  }).catch(() => { failed = true; console.error('[message-alerts] keyword alerts could not be made'); return null; });

  if (parentId) {
    if (parent && !nobody.includes(parent.user_id) && !mentionedUserIds.includes(parent.user_id)) {
      try {
        const notice = await createNotificationIfAllowed({
          id: noticeId(parent.user_id), org_id: orgId, user_id: parent.user_id, type: 'mention',
          title: `${senderName}${REPLY_NOTIFICATION_TITLE_SUFFIX}`, body,
          link: `${link}&thread=${encodeURIComponent(parentId)}`,
          // The notification is hidden once the reply it names is deleted. The
          // needs-you list keeps one entry per thread.
          metadata: { message_id: messageId, space_id: spaceId, attention_dedupe_key: `mention:${parentId}` },
        }, { channel: 'chat', spaceId, isMention: true, onConflictDoNothing: true });
        if (notice) await emitVisibleNotifications([notice]).catch(() => console.error('[message-alerts] a reply notice could not be shown live'));
      } catch { failed = true; console.error('[message-alerts] a reply notice could not be made'); }
    }
    if (parent && keywordMatched) {
      await notifyThreadRepliers({
        orgId, spaceId, space, parentId, replyId: messageId, senderName, body, noticeId,
        excludeUserIds: [...nobody, ...mentionedUserIds, ...nativeRecipientIds, ...keywordMatched, parent.user_id],
      }).catch(() => { failed = true; console.error('[message-alerts] earlier repliers could not be told'); });
    }
  } else if (promoted && keywordMatched) {
    const told = new Set([...nobody, ...mentionedUserIds, ...keywordMatched]);
    const recipients = members.map((member) => member.user_id).filter((userId) => !told.has(userId));
    await alertRoom({ orgId, spaceId, space, messageId, senderName, body, recipients, promoted, noticeId })
      .catch(() => { failed = true; console.error('[message-alerts] the room could not be told'); });
  }

  // An attempt that stopped between a notice and its Inbox entry left the notice alone: bring every one of them along.
  if (retry) await projectNotices(orgId, spaceId, messageId, mentionedUserIds);
  await followEdit({ orgId, spaceId, parentId, messageId, shown: message.content });
  if (failed) throw new Error('Some notices of a message could not be made');
}

/** The words a message was posted with: an edit keeps each earlier version (message_versions). */
async function postedContent(messageId: string): Promise<string | undefined> {
  const [first] = await db.select({ content: messageVersions.content }).from(messageVersions)
    .where(eq(messageVersions.message_id, messageId)).orderBy(asc(messageVersions.edited_at)).limit(1);
  return first?.content;
}

/**
 * The notice of a top-level message for the rest of its room: on each person's one entry for the room
 * (room-notices.ts). For the people of a broadcast it is a mention, with an entry of its own.
 */
async function alertRoom(input: {
  orgId: string; spaceId: string; space: { type: string; name: string }; messageId: string; senderName: string; body: string | null;
  recipients: readonly string[]; promoted: ReadonlySet<string>; noticeId: (userId: string) => string;
}): Promise<void> {
  const { orgId, spaceId, space, messageId, promoted } = input;
  const values = input.recipients.map((userId) => ({
    id: input.noticeId(userId),
    org_id: orgId,
    user_id: userId,
    // A broadcast notice is a mention: it passes "Mentions only" and lands in Needs you.
    type: promoted.has(userId) ? 'mention' as const : 'message' as const,
    ...roomNoticeText({ spaceId, space, messageId, senderName: input.senderName, body: input.body }),
  }));
  const startedAt = performance.now();
  const forRoom = values.filter((value) => !promoted.has(value.user_id));
  const plain = await allowedNotifications(forRoom, { channel: 'chat', spaceId, isMention: false, respectDnd: true });
  const told = new Set(await putOnRoomEntries({ orgId, spaceId, messageId, notices: plain.map((value) => ({ ...value, id: input.noticeId(value.user_id) })) }));
  // Each message is told of live under an id of its own, though it is on the entry the room already has.
  const at = new Date();
  await emitVisibleNotices(plain.filter((value) => told.has(value.user_id)).map((value) => ({
    ...value, id: roomAlertId(roomNoticeId(spaceId, value.user_id), messageId), body: value.body ?? null, link: value.link ?? null,
    metadata: value.metadata ?? null, is_read: false, created_at: at, updated_at: at,
  }))).catch(() => console.error('[message-alerts] room notices could not be shown live'));
  await settleAfterMessage({ orgId, spaceId, userIds: [...told] });
  if (forRoom.length > 0 && process.env.DEFT_CAPACITY_TRACE === '1') {
    console.info(logCapacityProfile('notification_fanout', {
      requested: forRoom.length, allowed: told.size, attention_mode: 'queued', total_ms: Math.round((performance.now() - startedAt) * 10) / 10,
    }));
  }
  // A broadcast is a tag (do-not-disturb.ts): Do Not Disturb keeps its Inbox item and holds only the
  // browser alert. A muted room, or one set to "nothing", still hears nothing.
  await emitVisibleNotifications(await createNotificationsIfAllowed(values.filter((value) => promoted.has(value.user_id)),
    { channel: 'chat', spaceId, isMention: true, onConflictDoNothing: true, ...INBOX_THROUGH_DO_NOT_DISTURB }));
}

/** The Inbox entries of the notices this message has, for any that has none yet; one that exists is left as it is. */
async function projectNotices(orgId: string, spaceId: string, messageId: string, mentionedUserIds: readonly string[]): Promise<void> {
  const members = await db.select({ user_id: spaceMembers.user_id }).from(spaceMembers).where(eq(spaceMembers.space_id, spaceId));
  const ids = [...new Set([...members.map((member) => member.user_id), ...mentionedUserIds])].map((userId) => messageAlertId(messageId, userId));
  if (ids.length === 0) return;
  await syncNotificationsToAttention(await db.select().from(notifications)
    .where(and(eq(notifications.org_id, orgId), inArray(notifications.id, ids))));
}

/**
 * An edit saved while the notices were being made found none to change
 * (message-notice-edit.ts). Reading the message under a shared lock waits for
 * an edit in progress; a later one finds the notices itself.
 */
async function followEdit(input: { orgId: string; spaceId: string; parentId: string | null; messageId: string; shown: string }): Promise<void> {
  const [now] = await db.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.id, input.messageId), eq(messages.org_id, input.orgId), eq(messages.is_deleted, false))).for('share');
  if (!now || now.content === input.shown) return;
  const mentionedUserIds = await resolveMentionedUserIds(plainMentionMarkers(now.content), input.orgId);
  await db.transaction((tx) => refreshMessageNoticeText(tx, {
    id: input.messageId, orgId: input.orgId, spaceId: input.spaceId, parentId: input.parentId, content: now.content, mentionedUserIds,
  }));
}
