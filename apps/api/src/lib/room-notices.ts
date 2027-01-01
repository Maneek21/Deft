import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { attentionEvents, attentionItems, notifications, users } from '@deft/db/schema';
import {
  filterVisibleAttentionItemsForDelivery, notificationToAttentionDraft, projectAttentionItemsForReader, type AttentionState,
} from './attention.js';
import { markChatMentionsSeen, roomMentionsReadSql } from './chat-mention-seen.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { emitToUser } from '../socket.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { roomEntryKey, roomNoticeId, stillUnseen } from './room-notice-ids.js';
import { storedRoomNoticeText, type RoomNoticeText } from './room-notice-text.js';
import { scheduleAttentionDeliveries } from './web-push.js';

/**
 * A person has one Inbox entry per room (a channel, a group chat, a direct
 * chat) for its plain messages: one attention item, one notice, one event
 * row, however many messages come. It shows the newest message and how many
 * more they have not read, and closes when they read the room; one they had
 * put "Own this" or "Later" on goes back to that message instead. Mentions,
 * keyword alerts and threads keep entries of their own.
 *
 * Every change of an entry holds the person's row in users first, then the
 * entry, then its notice.
 *
 * In the item's metadata: `room_since`, the message it opened with (its count
 * starts there); `unseen_from`, the version since which nothing on it was
 * seen, so an alert of an earlier message still waiting may leave;
 * `counted_early`, the messages it counts whose own job has not run yet;
 * `room_chosen`, the "Own this" or "Later" a message opened it from;
 * `room_after`, the message it showed when it was last cleared: that one and
 * all before it are not counted again.
 *
 * Up to COUNTED messages an entry is counted anew when one comes late or is
 * deleted; above that its number goes up or down by one.
 */
const COUNTED = 100;

type Item = typeof attentionItems.$inferSelect;
type Entry = Pick<Item, 'id' | 'org_id' | 'user_id' | 'state' | 'version' | 'event_count' | 'source_id' | 'metadata' | 'seen_at' | 'resolution'> & { chosen: Chosen | null };
/** "Own this" or "Later", with the message and the number the entry showed then. Times as the database writes them, in UTC. */
type Chosen = { state: 'acknowledged' | 'snoozed'; at: string | null; until: string | null; message_id: string; count: number };
type Notice = typeof notifications.$inferInsert & { id: string };

const OPEN: readonly AttentionState[] = ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'];
/** The person has put neither "Own this" nor "Later" on it: reading the room closes it. */
const CLOSES_WHEN_READ: readonly AttentionState[] = ['open_unseen', 'open_seen'];

const list = (values: ReadonlyArray<string | null>) => sql`${sql.param([...values])}::text[]`;

/** The follow-up of a room's notices, one per message: its row also says that the room was told. */
const toldKey = (messageId: string) => `room-notices:${messageId}`;

/** What the `notification-attention-sync` job of a room message carries besides the notices. */
export type RoomMessageJob = {
  messageId: string; spaceId: string;
  /** The entries that took the message, each with the version it had then. */
  versions: Record<string, number>;
};

/** People's rows, always the first lock, in one order. */
async function lockPeople(tx: CoreDatabaseTransaction, userIds: readonly string[]): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, [...userIds])).orderBy(users.id).for('no key update');
}

/** The people's entries for the room, locked as they are now. */
async function lockEntries(tx: CoreDatabaseTransaction, orgId: string, spaceId: string, userIds: readonly string[]): Promise<Map<string, Entry>> {
  const { rows } = await tx.execute(sql`SELECT id, org_id, user_id, state, version, event_count, source_id, metadata, seen_at, resolution,
      CASE WHEN state IN ('acknowledged', 'snoozed') THEN jsonb_build_object('state', state, 'at', acknowledged_at, 'until', snoozed_until, 'message_id', source_id, 'count', event_count)
        WHEN state IN ('open_unseen', 'open_seen') THEN metadata->'room_chosen' END AS chosen
    FROM attention_items
    WHERE org_id = ${orgId} AND user_id = ANY(${list(userIds)}) AND dedupe_key = ${roomEntryKey(spaceId)} ORDER BY id FOR NO KEY UPDATE`);
  return new Map((rows as Entry[]).map((row) => [row.user_id, row]));
}

const since = (item: Entry): string | null => typeof item.metadata.room_since === 'string' ? item.metadata.room_since : null;

/** What the entry goes back to once the room is read; null when it closes then, also once the time of "Later" has passed. */
const chosenOf = ({ chosen }: Entry): Chosen | null => chosen && (chosen.state === 'acknowledged' || Date.parse(`${chosen.until}Z`) > Date.now()) ? chosen : null;

/** The message up to which the person cleared the entry. One closed by a read needs none: what was read is not counted. */
function clearedTo(item: Entry): string | null {
  if (!OPEN.includes(item.state as AttentionState) && item.resolution !== 'read_in_chat') return item.source_id;
  return typeof item.metadata.room_after === 'string' ? item.metadata.room_after : null;
}

const countedEarly = (item: Entry): string[] => Array.isArray(item.metadata.counted_early) ? item.metadata.counted_early as string[] : [];

function withCountedEarly({ counted_early: _before, ...metadata }: Record<string, unknown>, early: readonly string[]): Record<string, unknown> {
  return early.length > 0 ? { ...metadata, counted_early: early } : metadata;
}

/** messageAlertId (message-alerts.ts) in SQL. */
function alertIdSql(messageId: SQL, userId: SQL): SQL {
  const part = (value: SQL) => sql`convert_to(${value}, 'UTF8')`;
  return sql`(SELECT substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-' || substr(h, 13, 4) || '-' || substr(h, 17, 4) || '-' || substr(h, 21, 12)
    FROM (SELECT encode(sha256(${part(sql`'message-alerts'`)} || '\\x00'::bytea || ${part(messageId)} || '\\x00'::bytea || ${part(userId)}), 'hex') AS h) hashed)`;
}

/** What a person's typed or voice message may carry; one with anything else (a forward, a hook's) is not counted or shown. */
const PLAIN_METADATA = [
  'documents', 'notice', 'reply_to_message_id', 'schedule', 'link_previews',
  'clip_id', 'clip_status', 'clip_summary', 'clip_duration_s', 'clip_user_name', 'clip_has_transcript',
];

type Span = { userId: string; /** Counted from this message on. */ from: string | null; /** Only later than this one. */ after?: string | null; /** Only earlier than this one. */ before: string };

/** The spans as rows, each with its person's place in the room and the times of its ends. */
const spansSql = (spaceId: string, spans: readonly Span[]): SQL => sql`
  unnest(${list(spans.map((s) => s.userId))}, ${list(spans.map((s) => s.from))}, ${list(spans.map((s) => s.after ?? null))}, ${list(spans.map((s) => s.before))})
    AS asked(user_id, from_id, after_id, before_id)
  JOIN space_members sm ON sm.space_id = ${spaceId} AND sm.user_id = asked.user_id
  JOIN messages upto ON upto.id = asked.before_id
  LEFT JOIN messages first ON first.id = asked.from_id
  LEFT JOIN messages past ON past.id = asked.after_id`;

/**
 * Message `m` is a plain one of the room in the person's span that they have
 * not read: not their own, not from before they joined, and none they have
 * another notice of. Whether it is deleted is not asked.
 */
const unreadSql = (orgId: string, spaceId: string): SQL => sql`m.org_id = ${orgId} AND m.space_id = ${spaceId} AND m.parent_id IS NULL
  AND m.created_at >= GREATEST(sm.last_read_at, sm.joined_at, first.created_at, past.created_at) AND (m.created_at, m.id) < (upto.created_at, upto.id)
  AND (m.created_at > sm.last_read_at) IS NOT FALSE
  AND ((m.created_at, m.id) >= (first.created_at, first.id)) IS NOT FALSE AND ((m.created_at, m.id) > (past.created_at, past.id)) IS NOT FALSE
  AND m.user_id <> asked.user_id AND EXISTS (SELECT 1 FROM users sender WHERE sender.id = m.user_id AND sender.kind = 'human')
  AND (m.metadata IS NULL OR jsonb_typeof(m.metadata) <> 'object' OR m.metadata - ${list(PLAIN_METADATA)} = '{}'::jsonb)
  AND NOT EXISTS (SELECT 1 FROM notifications own WHERE own.id = ${alertIdSql(sql`m.id`, sql`asked.user_id`)} AND own.type <> 'message')
  AND NOT EXISTS (SELECT 1 FROM native_reference_states named JOIN native_mention_deliveries told ON told.source_state_id = named.id
    WHERE named.org_id = m.org_id AND named.source_kind = 'message' AND named.source_id = m.id AND told.recipient_user_id = asked.user_id)`;

type Count = { count: number; /** Those of them whose own job has not run yet. */ early: string[] };

/** For each person, how many messages in their span they have not read. */
async function countUnread(tx: CoreDatabaseTransaction, orgId: string, spaceId: string, spans: readonly Span[]): Promise<Map<string, Count>> {
  if (spans.length === 0) return new Map();
  // A person's span is one short piece of the index by room and time (message_top_level_org_space_created_idx). Taking its
  // rows for many, the planner would read the room's whole index for each person; what follows here finds rows by their keys.
  await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
  const { rows } = await tx.execute(sql`
    WITH waiting AS MATERIALIZED (SELECT ARRAY(SELECT data->>'messageId' FROM job_queue
      WHERE org_id = ${orgId} AND name = 'message-alerts' AND status IN ('pending', 'running') AND data->>'spaceId' = ${spaceId}) AS ids)
    SELECT asked.user_id, found.count, found.early FROM waiting CROSS JOIN ${spansSql(spaceId, spans)}
    CROSS JOIN LATERAL (SELECT count(*)::int AS count, COALESCE(array_agg(m.id) FILTER (WHERE m.id = ANY(waiting.ids)), '{}') AS early
      FROM messages m WHERE ${unreadSql(orgId, spaceId)} AND m.is_deleted = false) found`);
  return new Map((rows as Array<{ user_id: string } & Count>).map(({ user_id, count, early }) => [user_id, { count, early }]));
}

/** For each person, the newest message in their span they have not read; one who has none is left out. */
async function newestUnread(tx: CoreDatabaseTransaction, orgId: string, spaceId: string, spans: readonly Span[]): Promise<Map<string, string>> {
  if (spans.length === 0) return new Map();
  const { rows } = await tx.execute(sql`SELECT asked.user_id, newest.id FROM ${spansSql(spaceId, spans)}
    CROSS JOIN LATERAL (SELECT m.id FROM messages m WHERE ${unreadSql(orgId, spaceId)} AND m.is_deleted = false
      ORDER BY m.created_at DESC, m.id DESC LIMIT 1) newest`);
  return new Map((rows as Array<{ user_id: string; id: string }>).map((row) => [row.user_id, row.id]));
}

/** The people who had this message, deleted now, among the unread ones of their span. */
async function whoCounted(tx: CoreDatabaseTransaction, orgId: string, spaceId: string, messageId: string, spans: readonly Span[]): Promise<Set<string>> {
  if (spans.length === 0) return new Set();
  const { rows } = await tx.execute(sql`SELECT asked.user_id FROM ${spansSql(spaceId, spans)}
    JOIN messages m ON m.id = ${messageId} AND ${unreadSql(orgId, spaceId)}`);
  return new Set((rows as Array<{ user_id: string }>).map((row) => row.user_id));
}

type Change = { entry: Entry; count: number; metadata: Record<string, unknown> };

/** Writes the entries, which the caller holds, in one statement: each its own number, all what they show now, if that changes. */
async function changeEntries(tx: CoreDatabaseTransaction, changes: readonly Change[], shown: Partial<Pick<Item, 'title' | 'body' | 'link' | 'source_id' | 'last_event_at'>> = {}): Promise<Item[]> {
  if (changes.length === 0) return [];
  const own = sql`${JSON.stringify(Object.fromEntries(changes.map(({ entry, count, metadata }) => [entry.id, [count, metadata]])))}::jsonb->${attentionItems.id}`;
  return tx.update(attentionItems).set({
    ...shown, event_count: sql`(${own}->>0)::int`, metadata: sql`${own}->1`, version: sql`${attentionItems.version} + 1`, updated_at: new Date(),
  }).where(inArray(attentionItems.id, changes.map(({ entry }) => entry.id))).returning();
}

/**
 * Puts a new message on the room entry of each of `notices`, the people the
 * rules let hear of it, in one transaction with its follow-up job (browser
 * alerts and the live entry). Answers those to be told of it live: nobody
 * when the room was told before, or the message is gone.
 *
 * Whoever has read the message already gets no entry. A message that comes
 * late, behind the one an entry shows, is counted there and changes nothing
 * else; it does not open an entry that was closed since, and is not counted
 * when the entry was cleared at a later message. One that an entry
 * shows already, since a later one was deleted, is only told of.
 */
export async function putOnRoomEntries(input: { orgId: string; spaceId: string; messageId: string; notices: readonly Notice[] }): Promise<string[]> {
  const { orgId, spaceId, messageId } = input;
  if (input.notices.length === 0) return [];
  const people = input.notices.map((notice) => notice.user_id);
  return db.transaction(async (tx) => {
    await lockPeople(tx, people);
    const { rows: told } = await tx.execute(sql`SELECT 1 FROM job_queue WHERE COALESCE(org_id, '') = ${orgId} AND dedupe_key = ${toldKey(messageId)}`);
    if (told.length > 0) return [];
    const entries = await lockEntries(tx, orgId, spaceId, people);
    // The message of the room right before this one is asked for once: whose entry shows it has nothing in between to count.
    const { rows } = await tx.execute(sql`
      WITH m AS MATERIALIZED (SELECT id, created_at FROM messages WHERE id = ${messageId} AND org_id = ${orgId} AND is_deleted = false),
      previous AS MATERIALIZED (SELECT p.id, p.created_at FROM messages p WHERE p.org_id = ${orgId} AND p.space_id = ${spaceId} AND p.parent_id IS NULL AND p.is_deleted = false
        AND (p.created_at, p.id) < ((SELECT created_at FROM m), (SELECT id FROM m)) ORDER BY p.created_at DESC, p.id DESC LIMIT 1)
      SELECT asked.user_id, own.id IS NOT NULL AS has_notice, COALESCE(sm.last_read_at >= m.created_at, false) AS read,
        shown.id IS NOT NULL AND NOT shown.is_deleted AS shows,
        COALESCE((shown.created_at, shown.id) > (m.created_at, m.id), false) AS shows_later,
        COALESCE(sm.last_read_at >= shown.created_at, false) OR COALESCE(sm.joined_at > shown.created_at, false) AS passed,
        COALESCE((m.created_at, m.id) < (first.created_at, first.id), false) AS before_first,
        COALESCE((m.created_at, m.id) <= (SELECT c.created_at, c.id FROM messages c WHERE c.id = asked.cleared_id), false) AS before_cleared,
        COALESCE((shown.created_at, shown.id) >= (previous.created_at, previous.id), false) AS shows_previous
      FROM unnest(${list(people)}, ${list(input.notices.map((notice) => notice.id))},
        ${list(people.map((id) => entries.get(id)?.source_id ?? null))}, ${list(people.map((id) => { const entry = entries.get(id); return entry ? since(entry) : null; }))},
        ${list(people.map((id) => { const entry = entries.get(id); return entry ? clearedTo(entry) : null; }))})
        AS asked(user_id, notice_id, shown_id, first_id, cleared_id)
      CROSS JOIN m LEFT JOIN previous ON true
      JOIN space_members sm ON sm.space_id = ${spaceId} AND sm.user_id = asked.user_id
      LEFT JOIN notifications own ON own.id = asked.notice_id
      LEFT JOIN messages shown ON shown.id = asked.shown_id
      LEFT JOIN messages first ON first.id = asked.first_id`);
    type Standing = { user_id: string; has_notice: boolean; read: boolean; shows: boolean; shows_later: boolean; /** Read, or from before they joined: not counted any more. */ passed: boolean; before_first: boolean; before_cleared: boolean; shows_previous: boolean };
    const standing = new Map((rows as Standing[]).map((row) => [row.user_id, row]));

    const live: string[] = [];
    const versions: Record<string, number> = {};
    const spans: Span[] = [];
    const steps: Array<{ notice: Notice; entry?: Entry; how: 'open' | 'next' | 'recount' | 'late'; first: string }> = [];
    for (const notice of input.notices) {
      const now = standing.get(notice.user_id);
      const entry = entries.get(notice.user_id);
      // They have a notice of it from an earlier attempt.
      if (!now || now.has_notice) continue;
      live.push(notice.user_id);
      if (now.read) continue;
      const open = entry && OPEN.includes(entry.state as AttentionState);
      if (entry?.source_id === messageId) {
        // Shown and counted since a later one was deleted (settleRoomEntries), before this told anyone.
        if (open) versions[entry.id] = entry.version;
        continue;
      }
      const later = now.shows && now.shows_later;
      if ((later && !open) || now.before_cleared) continue;
      if (!entry || !open) {
        steps.push({ notice, entry, how: 'open', first: messageId });
        continue;
      }
      const kept = since(entry);
      const first = now.before_first || !kept ? messageId : kept;
      // The count stands: only what lies between the two messages is added to it.
      const next = !later && now.shows && !now.passed && kept !== null && CLOSES_WHEN_READ.includes(entry.state as AttentionState);
      steps.push({ notice, entry, first, how: later ? 'late' : next ? 'next' : 'recount' });
      if (next ? !now.shows_previous : !later || entry.event_count <= COUNTED) {
        spans.push({ userId: notice.user_id, from: first, after: next ? entry.source_id : null, before: later ? entry.source_id : messageId });
      }
    }
    const others = await countUnread(tx, orgId, spaceId, spans);

    const shown = steps.filter((step) => step.how !== 'late');
    if (shown.length > 0) {
      const stored = await tx.insert(notifications).values(shown.map(({ notice }) => ({
        ...notice, id: roomNoticeId(spaceId, notice.user_id), is_read: false, created_at: sql`clock_timestamp()`,
        metadata: { ...notice.metadata as object, attention_dedupe_key: roomEntryKey(spaceId) },
      }))).onConflictDoUpdate({
        target: notifications.id,
        set: {
          title: sql`excluded.title`, body: sql`excluded.body`, link: sql`excluded.link`, is_read: false,
          // Which messages popped up is still asked by the alerts that wait (routes/notifications.ts, web-push.ts).
          metadata: sql`excluded.metadata || CASE WHEN ${notifications.metadata} ? 'shown_messages'
            THEN jsonb_build_object('shown_messages', ${notifications.metadata}->'shown_messages') ELSE '{}'::jsonb END`,
          created_at: sql`excluded.created_at`, updated_at: new Date(),
        },
      }).returning();
      const noticeOf = new Map(stored.map((row) => [row.user_id, row]));
      const items = await tx.insert(attentionItems).values(shown.map(({ notice, entry, how, first }) => {
        const draft = notificationToAttentionDraft(noticeOf.get(notice.user_id)!);
        const version = (entry?.version ?? 0) + 1;
        const { count: more, early } = others.get(notice.user_id) ?? { count: 0, early: [] };
        const { shown_messages: _shown, ...metadata } = draft.metadata!;
        const chosen = entry ? chosenOf(entry) : null;
        const cleared = entry ? clearedTo(entry) : null;
        const unseen = entry?.state === 'open_unseen' && !entry.seen_at && typeof entry.metadata.unseen_from === 'number';
        return {
          org_id: orgId, user_id: draft.userId, kind: draft.kind, lane: draft.lane, priority: draft.priority, state: 'open_unseen',
          dedupe_key: draft.dedupeKey, source_type: draft.sourceType, source_id: draft.sourceId, source_event_id: draft.sourceEventId,
          title: draft.title, body: draft.body ?? null, link: draft.link ?? null, last_event_at: draft.occurredAt!,
          metadata: withCountedEarly({
            ...metadata, room_since: first, unseen_from: unseen ? entry.metadata.unseen_from : version,
            ...(chosen ? { room_chosen: chosen } : {}), ...(cleared ? { room_after: cleared } : {}),
          },
            how === 'next' ? [...countedEarly(entry!), ...early] : early),
          event_count: (how === 'next' ? entry!.event_count : 0) + 1 + more, version,
        };
      })).onConflictDoUpdate({
        target: [attentionItems.org_id, attentionItems.user_id, attentionItems.dedupe_key],
        set: {
          ...Object.fromEntries(['kind', 'lane', 'priority', 'state', 'source_type', 'source_id', 'source_event_id', 'title', 'body', 'link',
            'metadata', 'last_event_at', 'event_count', 'version'].map((column) => [column, sql.raw(`excluded.${column}`)])),
          seen_at: null, acknowledged_at: null, snoozed_until: null, resolved_at: null, resolution: null, updated_at: new Date(),
        },
      }).returning({ id: attentionItems.id, user_id: attentionItems.user_id, version: attentionItems.version, source_event_id: attentionItems.source_event_id });
      for (const item of items) versions[item.id] = item.version;
      const fresh = items.filter((item) => !entries.has(item.user_id));
      // One record per entry, not per message: the back-fill and the previous version know the notice by it.
      if (fresh.length > 0) await tx.insert(attentionEvents).values(fresh.map((item) => ({
        org_id: orgId, attention_item_id: item.id, user_id: item.user_id, event_type: 'source_event', source_event_id: item.source_event_id!,
        payload: { source_type: 'message', source_id: messageId },
      }))).onConflictDoNothing();
    }
    const late = steps.filter((step) => step.how === 'late').map(({ entry, first }): Change => {
      const recounted = others.get(entry!.user_id);
      const early = countedEarly(entry!);
      return {
        entry: entry!, count: recounted ? 1 + recounted.count : entry!.event_count + (early.includes(messageId) ? 0 : 1),
        metadata: withCountedEarly({ ...entry!.metadata, room_since: first }, (recounted?.early ?? early).filter((id) => id !== messageId)),
      };
    });
    for (const { id, version } of await changeEntries(tx, late)) versions[id] = version;

    if (live.length > 0) await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'notification-attention-sync', {
      orgId, notificationIds: steps.map((step) => roomNoticeId(spaceId, step.notice.user_id)), enqueuedAt: new Date().toISOString(),
      roomMessage: { messageId, spaceId, versions } satisfies RoomMessageJob,
    }, { executor: tx, orgId, dedupeKey: toldKey(messageId), maxAttempts: 5 });
    return live;
  });
}

/** Of `userIds`, those whose open entry shows a message they have read, or one that is gone. */
async function withStaleEntry(orgId: string, spaceId: string, userIds: readonly string[]): Promise<string[]> {
  const { rows } = await db.execute(sql`SELECT ai.user_id FROM attention_items ai
    JOIN messages shown ON shown.id = ai.source_id AND shown.org_id = ai.org_id
    LEFT JOIN space_members sm ON sm.space_id = ${spaceId} AND sm.user_id = ai.user_id
    WHERE ai.org_id = ${orgId} AND ai.user_id = ANY(${list(userIds)}) AND ai.dedupe_key = ${roomEntryKey(spaceId)}
      AND ((ai.state = ANY(${list(OPEN)}) AND shown.is_deleted) OR (ai.state = ANY(${list(CLOSES_WHEN_READ)}) AND sm.last_read_at >= shown.created_at))`);
  return (rows as Array<{ user_id: string }>).map((row) => row.user_id);
}

/**
 * Brings the room entries of `userIds` in line with what they have read and
 * what is still there. The message shown is read: the entry closes, or shows
 * again the one they had put "Own this" or "Later" on, as it was then. It is
 * deleted: the newest one still unread takes its place, but none from before
 * the one that was chosen, which then shows again. The chosen one is deleted
 * too: the newest unread one before it, which was chosen with it, or it closes.
 * Otherwise only the number follows: counted anew up to COUNTED, or always
 * with `recount`; else one less for the message `gone`, if it was counted.
 * Nobody is alerted.
 */
async function settleRoomEntries(orgId: string, spaceId: string, userIds: readonly string[], { gone, recount = false }: { gone?: string; recount?: boolean } = {}): Promise<void> {
  if (userIds.length === 0) return;
  const changed = await db.transaction(async (tx) => {
    await lockPeople(tx, userIds);
    const entries = [...(await lockEntries(tx, orgId, spaceId, userIds)).values()].filter((entry) => OPEN.includes(entry.state as AttentionState));
    if (entries.length === 0) return [];
    // What a message opened each entry from; one that is owned or postponed now keeps that by itself.
    const chosen = new Map(entries.filter((entry) => CLOSES_WHEN_READ.includes(entry.state as AttentionState)).map((entry) => [entry.id, chosenOf(entry)]));
    const { rows } = await tx.execute(sql`SELECT asked.user_id, shown.is_deleted, COALESCE(sm.last_read_at >= shown.created_at, false) AS read,
        sm.user_id IS NOT NULL AS in_room, COALESCE(chosen.is_deleted, false) AS chosen_deleted
      FROM unnest(${list(entries.map((entry) => entry.user_id))}, ${list(entries.map((entry) => entry.source_id))},
        ${list(entries.map((entry) => chosen.get(entry.id)?.message_id ?? null))}) AS asked(user_id, shown_id, chosen_id)
      JOIN messages shown ON shown.id = asked.shown_id
      LEFT JOIN messages chosen ON chosen.id = asked.chosen_id
      LEFT JOIN space_members sm ON sm.space_id = ${spaceId} AND sm.user_id = asked.user_id`);
    const standing = new Map((rows as Array<{ user_id: string; is_deleted: boolean; read: boolean; in_room: boolean; chosen_deleted: boolean }>).map((row) => [row.user_id, row]));

    const close: Entry[] = [];
    const goBack: Entry[] = [];
    const showing = new Map<string, Change[]>();
    const show = (messageId: string, change: Change) => showing.set(messageId, [...showing.get(messageId) ?? [], change]);
    const again: Entry[] = [];
    const oneLess: Entry[] = [];
    for (const entry of entries) {
      const now = standing.get(entry.user_id);
      if (!now) continue;
      // The number of "Own this" and "Later" stays as they read; only a deleted message is taken from it.
      const follows = CLOSES_WHEN_READ.includes(entry.state as AttentionState);
      // Whoever has left the room gets no other words on it.
      if (!now.in_room) { if (now.is_deleted) close.push(entry); }
      else if (!now.is_deleted && now.read && follows) goBack.push(entry);
      else if ((now.is_deleted || follows) && (recount || entry.event_count <= COUNTED)) again.push(entry);
      else oneLess.push(entry);
    }
    const span = (entry: Entry): Span => ({ userId: entry.user_id, from: since(entry), before: entry.source_id! });
    const replaced = (entry: Entry) => standing.get(entry.user_id)!.is_deleted;
    const newest = await newestUnread(tx, orgId, spaceId, [...again, ...oneLess].filter(replaced).map((entry) => ({ ...span(entry), after: chosen.get(entry.id)?.message_id })));
    const counted = await countUnread(tx, orgId, spaceId, again.map(span));
    const lost = gone ? await whoCounted(tx, orgId, spaceId, gone, oneLess.map(span)) : new Set<string>();

    const same: Change[] = [];
    for (const entry of [...again, ...oneLess]) {
      const anew = counted.get(entry.user_id);
      const less = (replaced(entry) ? 1 : 0) + (lost.has(entry.user_id) ? 1 : 0);
      const count = Math.max(1, anew ? anew.count + (replaced(entry) ? 0 : 1) : entry.event_count - less);
      const change = { entry, count, metadata: anew ? withCountedEarly(entry.metadata, anew.early) : entry.metadata };
      const unread = newest.get(entry.user_id);
      if (!replaced(entry)) {
        if (entry.event_count !== count) same.push(change);
      } else if (unread) show(unread, change);
      else goBack.push(entry);
    }
    const chosenGone = (entry: Entry) => standing.get(entry.user_id)!.chosen_deleted;
    const older = await newestUnread(tx, orgId, spaceId, goBack.filter(chosenGone).map((entry) => ({ ...span(entry), before: chosen.get(entry.id)!.message_id })));
    const returning = new Set<string>();
    for (const entry of goBack) {
      const as = chosen.get(entry.id);
      const messageId = as && (chosenGone(entry) ? older.get(entry.user_id) : as.message_id);
      if (messageId) {
        show(messageId, { entry, count: Math.max(1, as.count - (chosenGone(entry) ? 1 : 0)), metadata: entry.metadata });
        returning.add(entry.id);
      } else close.push(entry);
    }
    const written = await changeEntries(tx, same);
    const back: Entry[] = [];
    for (const [messageId, changes] of showing) {
      const text = await storedRoomNoticeText({ orgId, spaceId, messageId }, tx);
      if (!text) {
        close.push(...changes.map(({ entry }) => entry));
        continue;
      }
      written.push(...await showInstead(tx, orgId, spaceId, changes, text));
      back.push(...changes.map(({ entry }) => entry).filter((entry) => returning.has(entry.id)));
    }
    const returned = await backToChosen(tx, back);
    return [...written.filter((item) => !returning.has(item.id)), ...returned, ...await closeItems(tx, close)];
  });
  await showChanged(changed);
}

/** Open pages show the entries as they are now, each to its own person while they may see it. */
async function showChanged(items: Item[]): Promise<void> {
  try {
    for (const item of await projectAttentionItemsForReader(await filterVisibleAttentionItemsForDelivery(items))) {
      emitToUser(item.org_id, item.user_id, 'attention:updated', item);
    }
  } catch {
    console.warn('[room-notices] changed entries could not be shown live');
  }
}

/** The entries show an earlier message again; their state stays. */
async function showInstead(tx: CoreDatabaseTransaction, orgId: string, spaceId: string, changes: readonly Change[], text: RoomNoticeText & { postedAt: Date }): Promise<Item[]> {
  const { postedAt, title, body, link } = text;
  const items = await changeEntries(tx, changes.map((change) => ({ ...change, metadata: { ...change.metadata, ...text.metadata } })),
    { title, body, link, source_id: String(text.metadata.message_id), last_event_at: postedAt });
  await tx.update(notifications).set({
    title, body, link, created_at: postedAt, updated_at: new Date(),
    metadata: sql`(${notifications.metadata} - 'shown_in_app_at') || ${JSON.stringify(text.metadata)}::jsonb`,
  }).where(and(inArray(notifications.id, changes.map(({ entry }) => roomNoticeId(spaceId, entry.user_id))), eq(notifications.org_id, orgId)));
  return items;
}

/** The entries are again as the person chose before the messages they have read now; their notices count as read. */
async function backToChosen(tx: CoreDatabaseTransaction, entries: readonly Entry[]): Promise<Item[]> {
  if (entries.length === 0) return [];
  const now = new Date();
  const chosen = (key: keyof Chosen) => sql`${attentionItems.metadata}->'room_chosen'->>${sql.raw(`'${key}'`)}`;
  const items = await tx.update(attentionItems).set({
    state: chosen('state'), acknowledged_at: sql`(${chosen('at')})::timestamp`, snoozed_until: sql`(${chosen('until')})::timestamp`,
    seen_at: sql`COALESCE(${attentionItems.seen_at}, ${now})`, metadata: sql`${attentionItems.metadata} - 'room_chosen'`,
    version: sql`${attentionItems.version} + 1`, updated_at: now,
  }).where(inArray(attentionItems.id, entries.map((entry) => entry.id))).returning();
  await readNotices(tx, items);
  return items;
}

async function readNotices(tx: CoreDatabaseTransaction, items: readonly Item[]): Promise<void> {
  await tx.update(notifications).set({ is_read: true }).where(and(
    eq(notifications.is_read, false),
    inArray(notifications.id, items.flatMap((item) => typeof item.metadata.legacy_notification_id === 'string' ? [item.metadata.legacy_notification_id] : [])),
  ));
}

/** Moves items to Activity, as clearing them does; their notices count as read. The caller holds the person's row. */
async function closeItems(tx: CoreDatabaseTransaction, items: readonly Pick<Item, 'id'>[]): Promise<Item[]> {
  if (items.length === 0) return [];
  const now = new Date();
  const closed = await tx.update(attentionItems).set({
    state: 'resolved', resolution: 'read_in_chat', resolved_at: now, seen_at: sql`COALESCE(${attentionItems.seen_at}, ${now})`, snoozed_until: null,
    version: sql`${attentionItems.version} + 1`, updated_at: now,
  }).where(and(inArray(attentionItems.id, items.map((item) => item.id)), inArray(attentionItems.state, [...OPEN]))).returning();
  if (closed.length === 0) return [];
  await readNotices(tx, closed);
  // One record of it per item, kept at the latest: an entry opens and closes many times.
  await tx.insert(attentionEvents).values(closed.map((item) => ({
    org_id: item.org_id, attention_item_id: item.id, user_id: item.user_id, event_type: 'resolved', source_event_id: `read-in-chat:${item.id}`,
    actor_user_id: item.user_id, payload: { resolution: 'read_in_chat', snoozed_until: null },
  }))).onConflictDoUpdate({
    target: [attentionEvents.org_id, attentionEvents.user_id, attentionEvents.source_event_id, attentionEvents.event_type],
    set: { created_at: sql`excluded.created_at` },
  });
  return closed;
}

/**
 * A read that committed while a message was being put on the entries found
 * none to close; a delete, none to change. Called once they are saved: any
 * later read or delete finds them itself.
 */
export async function settleAfterMessage(input: { orgId: string; spaceId: string; userIds: readonly string[] }): Promise<void> {
  if (input.userIds.length === 0) return;
  await settleRoomEntries(input.orgId, input.spaceId, await withStaleEntry(input.orgId, input.spaceId, input.userIds));
}

/**
 * The follow-up of a message put on its room's entries: open pages show each
 * entry, unless a later message changed it again and shows it itself, and the
 * message's browser alerts are queued. Safe to run again: an alert is queued
 * once per message and person.
 */
export async function showRoomMessage(orgId: string, { messageId, spaceId, versions }: RoomMessageJob): Promise<void> {
  const ids = Object.keys(versions);
  if (ids.length === 0) return;
  const { rows } = await db.execute(sql`SELECT ai.id, ai.user_id FROM attention_items ai WHERE ai.org_id = ${orgId} AND ai.id = ANY(${list(ids)})`);
  await settleAfterMessage({ orgId, spaceId, userIds: rows.map((row) => String(row.user_id)) });
  const visible = await filterVisibleAttentionItemsForDelivery(rows.map((row) => ({ id: String(row.id), org_id: orgId, user_id: String(row.user_id) })));
  for (const item of await projectAttentionItemsForReader(visible.filter((entry) => entry.version === versions[entry.id]))) {
    // "new" also for an entry that was there: the badge passes over a new one in Updates, and a message changes nothing else.
    emitToUser(item.org_id, item.user_id, 'attention:new', item);
  }
  await scheduleAttentionDeliveries(visible.filter((entry) => stillUnseen(entry, versions[entry.id]!))
    .map((entry) => ({ ...entry, version: versions[entry.id]! })), { roomMessageId: messageId });
}

/** The people whose room entry a deleted message was on, or counted in. Best effort: a delete never fails because of this. */
export async function roomMessageDeleted(input: { orgId: string; spaceId: string; messageId: string }): Promise<void> {
  try {
    const { rows } = await db.execute(sql`SELECT ai.user_id FROM space_members sm
      JOIN attention_items ai ON ai.org_id = ${input.orgId} AND ai.user_id = sm.user_id AND ai.dedupe_key = ${roomEntryKey(input.spaceId)}
      WHERE sm.space_id = ${input.spaceId} AND ai.state = ANY(${list(OPEN)})`);
    await settleRoomEntries(input.orgId, input.spaceId, (rows as Array<{ user_id: string }>).map((row) => row.user_id), { gone: input.messageId });
  } catch {
    console.error('[room-notices] the entries of a deleted message could not be changed');
  }
}

/** Open pages show the new words of an edited message (message-notice-edit.ts) on the entries it is on. Best effort, as above. */
export async function roomMessageEdited(input: { orgId: string; spaceId: string; messageId: string }): Promise<void> {
  try {
    await showChanged(await db.select().from(attentionItems).where(and(
      eq(attentionItems.org_id, input.orgId), eq(attentionItems.source_type, 'message'), eq(attentionItems.source_id, input.messageId),
      eq(attentionItems.dedupe_key, roomEntryKey(input.spaceId)), inArray(attentionItems.state, [...OPEN]),
    )));
  } catch {
    console.error('[room-notices] the entries of an edited message could not be shown live');
  }
}

/** Entries from before a room had one: taken in pages of PAGE, at most PAGES per read. */
const PAGE = 100;
const PAGES = 10;

type Reader = { orgId: string; userId: string; spaceId: string };

/** What reading the room may close or change: their open entry for it. */
const roomEntrySql = ({ orgId, userId, spaceId }: Reader): SQL => sql`FROM attention_items ai WHERE ai.org_id = ${orgId} AND ai.user_id = ${userId}
  AND ai.dedupe_key = ${roomEntryKey(spaceId)} AND ai.state IN ('open_unseen', 'open_seen')`;

/** And their open entries for its single messages that are read now. */
const singleEntriesSql = ({ orgId, userId, spaceId }: Reader): SQL => sql`FROM attention_items ai WHERE ai.org_id = ${orgId} AND ai.user_id = ${userId}
  AND ai.state IN ('open_unseen', 'open_seen') AND ai.dedupe_key LIKE 'message:%' AND ai.source_type = 'message' AND ai.metadata->>'space_id' = ${spaceId}
  AND EXISTS (SELECT 1 FROM messages m JOIN space_members sm ON sm.space_id = m.space_id AND sm.user_id = ai.user_id
    WHERE m.id = ai.source_id AND m.org_id = ai.org_id AND m.space_id = ${spaceId} AND m.parent_id IS NULL AND sm.last_read_at >= m.created_at)`;

/**
 * `userId` has read a room, whole or up to a message: their open entry for it
 * closes, or goes back to what they chose, or counts only what is left. So
 * do their open entries for single messages of the room, made before a room
 * had one entry, once those are read. "Own this" and "Later" stay. Reading a thread is not reading the room.
 *
 * Best effort: a read must never fail because of this.
 */
async function closeReadEntries(input: Reader, waiting: { room: boolean; single: boolean }): Promise<void> {
  const { orgId, userId, spaceId } = input;
  try {
    if (waiting.room) await settleRoomEntries(orgId, spaceId, [userId], { recount: true });
    for (let page = 0; waiting.single && page < PAGES; page += 1) {
      // In no order, so that a page is not found by sorting all of them.
      const { rows } = await db.execute(sql`SELECT ai.id ${singleEntriesSql(input)} LIMIT ${PAGE + 1}`);
      const found = rows as Array<{ id: string }>;
      const single = found.slice(0, PAGE);
      const closed = single.length === 0 ? [] : await db.transaction(async (tx) => {
        await lockPeople(tx, [userId]);
        // "Own this" or "Later" pressed since then stays.
        const still = await tx.select({ id: attentionItems.id }).from(attentionItems)
          .where(and(inArray(attentionItems.id, single.map((item) => item.id)), inArray(attentionItems.state, [...CLOSES_WHEN_READ])))
          .orderBy(attentionItems.id).for('no key update');
        return closeItems(tx, still);
      });
      // Open pages read their list and number again on any one of them.
      for (const lane of new Set(closed.map((item) => item.lane))) {
        emitToUser(orgId, userId, 'attention:updated', { id: closed.find((item) => item.lane === lane)!.id, lane });
      }
      if (found.length <= PAGE || closed.length === 0) break;
    }
  } catch {
    console.error('[room-notices] the entry of a room that was read could not be closed');
  }
}

/**
 * What the Inbox does once `userId` has read a room: the mentions they read
 * there are seen (chat-mention-seen.ts), its entry closes. Most reads have
 * neither, which one query tells. Never fails the read.
 */
export async function roomRead(input: Reader): Promise<void> {
  let waiting: { mentions: boolean; room: boolean; single: boolean } | undefined;
  try {
    [waiting] = (await db.execute(sql`SELECT ${roomMentionsReadSql(input.orgId, input.userId, input.spaceId)} AS mentions,
      EXISTS (SELECT 1 ${roomEntrySql(input)}) AS room, EXISTS (SELECT 1 ${singleEntriesSql(input)}) AS single`)).rows as Array<{ mentions: boolean; room: boolean; single: boolean }>;
  } catch {
    console.error('[room-notices] what a read of a room changes in the Inbox could not be read');
  }
  if (waiting?.mentions) await markChatMentionsSeen(input);
  if (waiting?.room || waiting?.single) await closeReadEntries(input, waiting);
}
