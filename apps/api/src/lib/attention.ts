import { withoutUnverifiableReplyText } from './reply-notification-text.js';
import { withoutHiddenRequesters } from './access-request-notice-people.js';
import { withoutUnreadablePreps } from './meeting-prep-access.js';
import { withMentionNames } from './mention-preview-text.js';
import { and, desc, eq, inArray, lte, ne, sql, type SQL } from 'drizzle-orm';
import {
  agentActionApprovers,
  agentActions,
  attentionEvents,
  attentionItems,
  notifications,
  orgMembers,
  messages,
  projects,
  spaceMembers,
  spaces,
  tasks,
  users,
} from '@deft/db/schema';
import { db } from './db.js';
import { againAfterDeadlock } from './deadlock.js';
import { emitToUser } from '../socket.js';
import { isModuleGovernedWriteActionName } from './module-action-visibility.js';
import { isRoomEntry } from './room-notice-ids.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { scheduleAttentionDeliveries, scheduleAttentionDelivery } from './web-push.js';
import {
  EVERY_NOTICE, nativeDeliveryAccessSql, nativeNotificationAccessSqlLeaving, noticeShapeColumns, noticeShapeOf, type NoticeShape,
} from './native-mention-visibility.js';
import { taskAliasColumns, taskHiddenFromGuestSql, visibleTaskSql } from './task-visibility.js';
import { signOffNoticeVisibleSql } from './task-sign-off-sql.js';
import { taskProjectHiddenFromGuestSql } from './project-visibility.js';
import { publicSpaceVisibleSql } from './space-visibility.js';
import { previewContentByReader } from './action-content.js';
import { onEventSql } from './event-people.js';
import { visibleDocumentIdViewOrEditSql } from './document-access.js';
import { sheetsEnabled } from './sheets-enabled.js';
import { DOCUMENT_DRAFT_ACTION, DOCUMENT_DRAFT_ITEM_BODY, documentTextHiddenFrom, draftItemBodySql, EDIT_SUMMARY_HIDDEN, isDraftTextAction } from './document-draft-params.js';
import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { isDestructiveAction } from './agent-approval.js';
import { EXPIRED_SUGGESTION_SUBTYPE, type AnyNotificationType } from './notification-types.js';
import { actionReviewerCandidateSql, loadActionReviewers, withActionRequesterSql } from './agent-action-requester.js';
import {
  currentRoleReviewableActionSql, EVERY_REVIEW_GATE_ACTION, readReviewGateScope, type ReviewGateScope,
} from './agent-action-review-gate.js';

export type AttentionLane = 'needs_you' | 'updates';
export type AttentionPriority = 'critical' | 'high' | 'normal' | 'low';
export type AttentionState =
  | 'open_unseen'
  | 'open_seen'
  | 'acknowledged'
  | 'snoozed'
  | 'resolved'
  | 'expired'
  | 'superseded';

export type AttentionDraft = {
  orgId: string;
  userId: string;
  kind: string;
  lane: AttentionLane;
  priority: AttentionPriority;
  dedupeKey: string;
  /** One of `ATTENTION_SOURCE_TYPES`: a new type needs a decision about its access rule there. */
  sourceType: AttentionSourceType;
  sourceId: string;
  sourceEventId: string;
  title: string;
  body?: string | null;
  link?: string | null;
  metadata?: Record<string, unknown>;
  dueAt?: Date | null;
  urgentAt?: Date | null;
  occurredAt?: Date;
};

/**
 * Every `attention_items.source_type` the code writes (the column is free
 * text). A type with an entry in `SOURCE_TYPE_ACCESS` is shown only while its
 * source's own access rule passes; every other type is shown to the item's
 * owner on the legacy-notification check alone. A new source type goes here,
 * with a deliberate choice about whether it needs an access rule there:
 * `AttentionDraft.sourceType` will not compile without it, and
 * test/attention-visibility-narrowing-db.test.ts scans the API for
 * `sourceType` literals. A direct insert into the table bypasses both.
 */
export const ATTENTION_SOURCE_TYPES = [
  'agent', 'agent_action', 'agent_channel_event', 'app_integration_source', 'app_run', 'calendar',
  'cross_reference', 'document', 'document_access_request', 'message', 'native_mention', 'note', 'notification', 'space', 'task',
  'task_sign_off', 'wiki_page',
] as const;

export type AttentionSourceType = typeof ATTENTION_SOURCE_TYPES[number];

/** What a read or a change found on its rows: their source types, the scope of the approval items' actions, and what their notices name. */
function isReadScope(scope: AttentionSourceScope): scope is AttentionReadScope {
  return scope !== 'all' && !Array.isArray(scope);
}

/**
 * The review gate's scope for approval items: narrowed only by what a read
 * found on its snapshot (`AttentionReadScope.approvals`), never by source type
 * strings, which are stored free text. Otherwise the whole gate.
 */
function approvalGateScope(scope: AttentionSourceScope): ReviewGateScope {
  return isReadScope(scope) ? scope.approvals : EVERY_REVIEW_GATE_ACTION;
}

/**
 * A rule the Inbox rule asks once for an item and for the notice it came from
 * (visibleAttentionCondition, sharedChecksSql), not in the item's own branch.
 */
const SHARED_CHECK = 'shared check';

/** The access rule of each source type that has one, for reader `userId`. */
const SOURCE_TYPE_ACCESS: Partial<Record<AttentionSourceType,
  ((userId: string | SQL, sourceTypes: AttentionSourceScope) => SQL) | typeof SHARED_CHECK>> = {
  // A guest sees a task item only while they may see the task (task-visibility.ts);
  // for an owner, admin or member, and for an id naming no task, always true.
  task: (userId) => sql`(${guestTaskChecksSql(userId, sql`${attentionItems.source_id}`)})`,
  // A sign-off of a task (task-sign-offs.ts): the item names the task and its
  // text, so only while the task is there and the reader may see it, in every role.
  task_sign_off: (userId) => signOffNoticeVisibleSql(userId, sql`${attentionItems.source_id}`, sql`${attentionItems.org_id}`),
  // An agent's request for help on a task (cooperative.ts) names the task in
  // its metadata and carries the agent's text about it: only while the reader
  // may see that task now, owners and admins included (W2-FIX-006). For a
  // guest it is also hidden once the task's project is not connected to what
  // the guest can see (project-visibility.ts).
  agent_channel_event: (userId) => sql`(${agentHelpTaskSql(userId)}
    AND ${guestTaskChecksSql(userId, sql`${attentionItems.metadata}->>'task_id'`)})`,
  // A reminder, or a notice about an event (event-replies.ts): only for an
  // active member. An invitation or a new time also needs the event, with the
  // reader still on it; the answers need the reader to organize it still. A
  // cancellation was written for who was on the event, which is gone.
  calendar: (userId) => sql`(COALESCE((SELECT calendar_reader.is_active FROM org_members calendar_reader
        WHERE calendar_reader.org_id = ${attentionItems.org_id} AND calendar_reader.user_id = ${userId}), false)
      AND CASE
        WHEN ${attentionItems.kind} NOT IN ('event_invite', 'event_replies') THEN true
        WHEN ${attentionItems.kind} = 'event_invite' AND ${attentionItems.metadata}->>'notice' = 'cancelled' THEN true
        ELSE COALESCE((SELECT CASE WHEN ${attentionItems.kind} = 'event_replies' THEN noticed_event.user_id = ${userId}
            ELSE ${onEventSql('noticed_event', userId)} END
          FROM events noticed_event
          WHERE noticed_event.id = ${attentionItems.source_id} AND noticed_event.org_id = ${attentionItems.org_id}), false) END)`,
  // A mention of the reader (native-mentions.ts): shown while its delivery
  // passes nativeDeliveryAccessSql, the check a notice naming a delivery takes.
  native_mention: SHARED_CHECK,
  // A document shared with the reader (F9): shown only while they can open it
  // (lib/document-access.ts), at view.
  document: SHARED_CHECK,
  // A request for access to a document (B3), on a reviewer's item: shown only
  // while the request is pending and the reader can edit its document (a
  // request that is not pending, or not there, names no document, so the
  // check fails).
  document_access_request: SHARED_CHECK,
  message: (userId) => sql`EXISTS (
        SELECT 1
        FROM ${messages}
        INNER JOIN ${spaces} ON ${spaces.id} = ${messages.space_id}
        LEFT JOIN ${spaceMembers}
          ON ${spaceMembers.space_id} = ${spaces.id}
          AND ${spaceMembers.user_id} = ${userId}
        WHERE ${messages.id} = ${attentionItems.source_id}
          AND ${messages.org_id} = ${attentionItems.org_id}
          AND ${messages.is_deleted} = false
          AND ((${spaces.is_archived} = false AND ${publicSpaceVisibleSql(spaces.type, spaces.org_id, userId)}) OR ${spaceMembers.id} IS NOT NULL)
        OFFSET 0
      )`,
  space: (userId) => sql`EXISTS (
        SELECT 1
        FROM ${spaces}
        LEFT JOIN ${spaceMembers}
          ON ${spaceMembers.space_id} = ${spaces.id}
          AND ${spaceMembers.user_id} = ${userId}
        WHERE ${spaces.id} = ${attentionItems.source_id}
          AND ${spaces.org_id} = ${attentionItems.org_id}
          AND ((${spaces.is_archived} = false AND ${publicSpaceVisibleSql(spaces.type, spaces.org_id, userId)}) OR ${spaceMembers.id} IS NOT NULL)
        OFFSET 0
      )`,
  // The gate as the value of a lookup by primary key, not inside EXISTS:
  // PostgreSQL plans an EXISTS here twice (per row, and hashed over every
  // action), which doubled the review gate's planning memory.
  agent_action: (userId, sourceTypes) => {
    const allowed = isReadScope(sourceTypes) && sourceTypes[reviewedItems];
    if (allowed) return sql`(${attentionItems.user_id} = ${userId}
      AND ${attentionItems.id} = ANY(${sql.param(allowed)}::text[]))`;
    return approvalItemSql(sql`${userId}`, approvalGateScope(sourceTypes));
  },
};

function approvalItemSql(userId: SQL, scope: ReviewGateScope): SQL {
  return sql`COALESCE((
        SELECT ${currentRoleReviewableActionSql(userId, scope)}
        FROM ${agentActions}
        WHERE ${agentActions.id} = ${attentionItems.source_id}
          AND ${agentActions.org_id} = ${attentionItems.org_id}
      ), false)`;
}

/** Only a read on the same snapshot can supply the items their owners may review. */
const reviewedItems = Symbol('reviewedItems');

/** The source types with an access rule of their own. */
export const ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE: readonly string[] = Object.keys(SOURCE_TYPE_ACCESS);

/**
 * What `readAttentionWithSourceTypes` read on its snapshot, or
 * `writeAttentionWithSourceTypes` on the rows it locked: the source types
 * of the rows, and the review gate's scope for the actions of the approval
 * items among them (`ReviewGateScope`), kept apart from the types.
 */
export type AttentionReadScope = Readonly<{
  types: readonly string[];
  approvals: ReviewGateScope;
  [reviewedItems]?: readonly string[];
  noLegacyNotices?: true;
  /** What the notices the rows came from name (NoticeShape); the whole notice rule when absent. */
  notices?: NoticeShape;
}>;

/**
 * Which rows a visibility condition must cover: `'all'`, the types of the
 * rows it will be evaluated on (`attentionSourceTypesOf`: the approval and
 * the notice rule are whole), what `readAttentionWithSourceTypes` read (both
 * narrowed), or what `writeAttentionWithSourceTypes` read (the approval rule
 * is the whole gate, the notice rule narrowed).
 */
export type AttentionSourceScope = 'all' | readonly string[] | AttentionReadScope;

/**
 * Whether `userId` may see an attention item (the Inbox's visibility rule).
 * `userId` may be a column of the statement: with the item's own `user_id`,
 * one statement asks for many people's items, each under its owner
 * (`filterVisibleAttentionItemsForDelivery`).
 *
 * PostgreSQL plans every branch of the condition whatever the row, and a
 * backend keeps the memory planning took until its connection closes. Pass
 * the source types the rows can have so only their rules are planned (a
 * message item: a few MB; an approval item, the review gate, more; the whole
 * condition, the sum). A row whose type has a rule that was not
 * asked for is not visible (fail closed), so name every type the statement
 * can meet; on rows of the named types and of types with no rule the result
 * is exactly the `'all'` result. A read's scope (`AttentionReadScope`) narrows
 * the approval rule the same way, by the kinds of the items' actions, and the
 * notice rule by what the notices name. A task
 * item, an agent's help request naming a task, and a notice (legacy
 * notification) naming a task in its metadata or link, are hidden from a guest
 * who may not see that task (task-visibility.ts).
 *
 * A check the rule needs in two places is written once (sharedChecksSql), on
 * every id the row needs it for: the mention delivery check (a mention item,
 * and a notice naming a delivery), the document check (a document or
 * access-request item, and a notice naming a document), and, when both kinds
 * are planned, a guest's task check (a task item, and an agent's help request
 * naming a task). Each copy was planned in full; one copy plans as one. The
 * answers are those of the rule asked in both places
 * (test/fixtures/attention-rule-170-reference.ts holds that rule).
 */
export function visibleAttentionCondition(userId: string | SQL, sourceTypes: AttentionSourceScope) {
  const ruled = Object.keys(SOURCE_TYPE_ACCESS) as AttentionSourceType[];
  const types = isReadScope(sourceTypes) ? sourceTypes.types : sourceTypes;
  const planned = types === 'all' ? ruled : ruled.filter((type) => types.includes(type));
  const typeList = (list: readonly string[]) => sql.join(list.map((type) => sql.raw(`'${type}'`)), sql`, `);
  // The checks asked in two places, each asked once (sharedChecksSql): the
  // mention delivery check (a mention item, and a notice naming a delivery),
  // the document check (a document or access-request item, and a notice
  // naming a document), and a guest's task check (a task item, and an agent's
  // help request naming a task, when both are planned).
  const deliveryItems = planned.filter((type) => type === 'native_mention');
  const documentItems = planned.filter((type) => type === 'document' || type === 'document_access_request');
  const guestTaskItems = planned.includes('task') && planned.includes('agent_channel_event');
  const notice = nativeNotificationAccessSqlLeaving(userId, sql`${attentionItems.metadata}`, sql`${attentionItems.org_id}`,
    sql`${attentionItems.link}`, sql`${attentionItems.kind}`, { delivery: deliveryItems.length > 0, document: documentItems.length > 0 },
    isReadScope(sourceTypes) ? sourceTypes.notices : EVERY_NOTICE);
  const fromNotice = sql`(${attentionItems.metadata}->>'legacy_notification_id' IS NOT NULL)`;
  const branches = planned.map((type) => {
    const rule = SOURCE_TYPE_ACCESS[type]!;
    if (rule === SHARED_CHECK) return sql`OR ${attentionItems.source_type} = ${sql.raw(`'${type}'`)}`;
    if (guestTaskItems && type === 'task') return sql`OR ${attentionItems.source_type} = 'task'`;
    if (guestTaskItems && type === 'agent_channel_event') {
      return sql`OR (${attentionItems.source_type} = 'agent_channel_event' AND ${agentHelpTaskSql(userId)})`;
    }
    return sql`OR (${attentionItems.source_type} = ${sql.raw(`'${type}'`)} AND ${rule(userId, sourceTypes)})`;
  });
  const shared: SQL[] = [];
  if (deliveryItems.length > 0) {
    shared.push(sharedChecksSql([
      { id: notice.left.deliveryId, when: fromNotice },
      { id: sql`${attentionItems.source_id}`, when: sql`${attentionItems.source_type} = 'native_mention'`, evenNull: true },
    ], (id) => nativeDeliveryAccessSql(userId, id, sql`${attentionItems.org_id}`, { planOnce: true })));
  }
  if (documentItems.length > 0) {
    shared.push(sharedChecksSql([
      { id: notice.left.documentId, view: notice.left.documentViewSuffices, when: fromNotice },
      { id: documentItemIdSql(), view: sql`(${attentionItems.source_type} = 'document')`,
        when: sql`${attentionItems.source_type} IN (${typeList(documentItems)})`, evenNull: true },
    ], (id, view) => visibleDocumentIdViewOrEditSql(userId, sql`${attentionItems.org_id}`, id, view!)));
  }
  if (guestTaskItems) {
    shared.push(sql`(${attentionItems.source_type} NOT IN ('task', 'agent_channel_event')
      OR (${guestTaskChecksSql(userId, sql`CASE WHEN ${attentionItems.source_type} = 'task' THEN ${attentionItems.source_id}
        ELSE ${attentionItems.metadata}->>'task_id' END`)}))`);
  }
  return sql<boolean>`(
    (${attentionItems.metadata}->>'legacy_notification_id' IS NULL OR
      ${isReadScope(sourceTypes) && sourceTypes.noLegacyNotices ? sql`false` : notice.condition})
    AND (
    ${attentionItems.source_type} NOT IN (${typeList(ruled)})
    ${sql.join(branches, sql` `)}
    )${sql.join(shared.map((check) => sql`
    AND ${check}`))}
  )`;
}

/** A guest's checks on the task `taskId` names: they may see the task, and its project (task-visibility.ts, project-visibility.ts). */
function guestTaskChecksSql(userId: string | SQL, taskId: SQL): SQL {
  return sql`NOT ${taskHiddenFromGuestSql(userId, taskId, sql`${attentionItems.org_id}`)}
    AND NOT ${taskProjectHiddenFromGuestSql(userId, taskId, sql`${attentionItems.org_id}`)}`;
}

/** An agent's help request names no task the reader may not see (its rule without the guest's checks). */
function agentHelpTaskSql(userId: string | SQL): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM tasks assist_task
    WHERE assist_task.id = ${attentionItems.metadata}->>'task_id' AND assist_task.org_id = ${attentionItems.org_id}
      AND NOT ${visibleTaskSql(userId, taskAliasColumns('assist_task'))} OFFSET 0)`;
}

/**
 * True when `check` holds for each entry whose `when` holds: its id, and its
 * `view` when the check takes one. `check` is written, and so planned, once
 * for every entry, instead of once per place the rule asks it. An entry
 * whose id is null is left out (a notice naming no delivery or document),
 * unless `evenNull`: then the check runs on the null id and fails, as the
 * item's own rule did (an access request that is no longer pending names no
 * document). Each check is never null, so this is the AND of the checks; a
 * check that ever answered null would hide the item (fail closed).
 */
function sharedChecksSql(
  entries: Array<{ id: SQL; view?: SQL; when: SQL; evenNull?: boolean }>,
  check: (id: SQL, view?: SQL) => SQL,
): SQL {
  const withView = entries.some((entry) => entry.view !== undefined);
  const rows = entries.map((entry) => sql`SELECT (${entry.id})::text AS id${
    withView ? sql`, (${entry.view ?? sql`true`})::boolean AS view` : sql``} WHERE (${entry.when})${
    entry.evenNull ? sql`` : sql` AND (${entry.id}) IS NOT NULL`}`);
  return sql`COALESCE((SELECT bool_and(COALESCE(${check(sql.raw('shared_check.id'), withView ? sql.raw('shared_check.view') : undefined)}, false))
    FROM (${sql.join(rows, sql` UNION ALL `)}) shared_check), true)`;
}

/**
 * The document a document or access-request item names: a document item's
 * source, or the document of the item's request while that request is
 * pending (null otherwise).
 */
function documentItemIdSql(): SQL {
  return sql`CASE WHEN ${attentionItems.source_type} = 'document' THEN ${attentionItems.source_id}
    ELSE (SELECT access_request_item.document_id FROM document_access_requests access_request_item
      WHERE access_request_item.id = ${attentionItems.source_id}
        AND access_request_item.org_id = ${attentionItems.org_id}
        AND access_request_item.status = 'pending') END`;
}

/** The distinct source types of `rows`, for `visibleAttentionCondition`. */
export function attentionSourceTypesOf(rows: ReadonlyArray<{ source_type: string }>): string[] {
  return [...new Set(rows.map((row) => row.source_type))];
}

export type AttentionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const fromNoticeSql = sql<boolean>`(${attentionItems.metadata}->>'legacy_notification_id' IS NOT NULL)`;

/** What the notice an item came from names; nothing for an item that came from none, whose own names no rule asks about. */
const itemNoticeColumns = Object.fromEntries(Object.entries(
  noticeShapeColumns(sql`${attentionItems.metadata}`, sql`${attentionItems.link}`, sql`${attentionItems.kind}`),
).map(([part, names]) => [part, sql<boolean>`(CASE WHEN ${fromNoticeSql} THEN ${names} ELSE false END)`])) as ReturnType<typeof noticeShapeColumns>;

/**
 * For a read that cannot know its rows' types in advance (a list, a count, a
 * lookup by id): reads the source types of the items `where` selects and runs
 * `read` on the SAME snapshot (one REPEATABLE READ, read-only transaction),
 * so `visibleAttentionCondition(user, sourceTypes)` there answers exactly as
 * the whole rule would on that snapshot. `where` must select every row `read`
 * applies the condition to. Run every statement of `read` on `tx`.
 *
 * When approval items are among them it also reads the kinds of their actions
 * (`AttentionReadScope.approvals`), so the approval rule plans only the
 * checks those actions need (release 152). What the items' notices name is
 * read with the types, so the notice rule plans only the checks they need.
 */
export async function readAttentionWithSourceTypes<T>(
  where: SQL | undefined,
  read: (tx: AttentionTx, sourceTypes: AttentionReadScope) => Promise<T>,
  // Only for a page ordered by last_event_at DESC, id DESC. Include its lookahead.
  pageSize?: number,
): Promise<T> {
  if (!where) throw new Error('readAttentionWithSourceTypes needs a filter');
  return db.transaction(async (tx) => {
    const rows = await tx.selectDistinct({
      source_type: attentionItems.source_type,
      legacy: fromNoticeSql,
      ...itemNoticeColumns,
    }).from(attentionItems).where(where);
    const types = attentionSourceTypesOf(rows);
    const notices = noticeShapeOf(rows);
    const approvals = types.includes('agent_action')
      ? await readReviewGateScope(tx, sql`FROM ${attentionItems}
        JOIN ${agentActions} approval_action
          ON approval_action.id = ${attentionItems.source_id} AND approval_action.org_id = ${attentionItems.org_id}
        WHERE ${where} AND ${attentionItems.source_type} = 'agent_action'`, 'approval_action')
      : EVERY_REVIEW_GATE_ACTION;
    if (!types.includes('agent_action') || !approvals.employeeActions) {
      return read(tx, Object.freeze({ types, approvals, notices }));
    }
    // Counts and other unbounded reads keep the gate inside SQL. Never send
    // the viewer's entire set of approval ids to the app and back. A legacy
    // notice can independently hide an approval, so keep those checks in the
    // same filter when any approval here comes from a notice.
    const scope = rows.some(row => row.legacy) ? { types, approvals, notices } : { types, approvals, notices, noLegacyNotices: true as const };
    if (!pageSize || rows.some(row => row.source_type === 'agent_action' && row.legacy)) {
      return read(tx, Object.freeze(scope));
    }
    // The first N visible items cannot contain an approval after the first
    // N visible approvals. Sort before the gate so even a page spanning both
    // lanes can stop checking access once it has that many.
    const ordered = tx.select().from(attentionItems).where(and(where, eq(attentionItems.source_type, 'agent_action')))
      .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id))
      .offset(sql`0` as unknown as number).as('attention_items');
    const items = await tx.select({ id: ordered.id }).from(ordered)
      .where(approvalItemSql(sql`${ordered.user_id}`, approvals))
      .orderBy(desc(ordered.last_event_at), desc(ordered.id)).limit(pageSize);
    return read(tx, Object.freeze({ ...scope, [reviewedItems]: Object.freeze(items.map(item => item.id)) }));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/**
 * For a change gated on visibility: locks the items `where` selects (FOR NO
 * KEY UPDATE, as the update itself would, in id order: an insert that only
 * references an item, such as its events and deliveries, does not wait) and
 * runs `write` in the same transaction with their source types, what the
 * notices they came from name, and their ids, so the rule plans only the
 * checks they need, as a read's does (`readAttentionWithSourceTypes`).
 *
 * The types and names are read from the items' own columns alone
 * (`source_type`, `metadata`, `link`, `kind`), by the statement that locks
 * them. When it waited for another change of an item, PostgreSQL works out
 * its `where` and these columns again from the row that change committed, and
 * nobody else can change a locked row before this transaction ends: `write`
 * meets each item as it was read here. The first statement of `write` that
 * changes an item is the last to ask the rule about it. What the items name
 * (a room, a task, a document) is not locked: the rule reads it when `write`
 * runs. So is the action of an approval, whose kind may change meanwhile: its
 * rule stays the whole review gate.
 *
 * `write` changes ONLY those locked ids (`lockedIds`),
 * so no item's type can change before `write` reads it, and the change never
 * waits on, or partly takes, an item that arrived or reopened after the lock:
 * such an item is left out of it whole, as if it had arrived a moment later.
 * `write` is not called when nothing was locked. A deadlock (another writer
 * locking the same items in another order) retries the whole transaction, at
 * most twice. Run every statement of `write` on `tx`.
 */
export async function writeAttentionWithSourceTypes<T>(
  where: SQL | undefined,
  write: (tx: AttentionTx, sourceTypes: AttentionReadScope, lockedIds: string[]) => Promise<T>,
  nothingLocked: T,
): Promise<T> {
  if (!where) throw new Error('writeAttentionWithSourceTypes needs a filter');
  return againAfterDeadlock(() => db.transaction(async (tx) => {
    const rows = await tx.select({ id: attentionItems.id, source_type: attentionItems.source_type, ...itemNoticeColumns }).from(attentionItems)
      .where(where).orderBy(attentionItems.id).for('no key update');
    if (rows.length === 0) return nothingLocked;
    const scope = Object.freeze({ types: attentionSourceTypesOf(rows), approvals: EVERY_REVIEW_GATE_ACTION, notices: noticeShapeOf(rows) });
    return write(tx, scope, rows.map((row) => row.id));
  }));
}

/**
 * `attention_items.id` is one of `lockedIds`, bound as ONE array parameter:
 * a lock can hold more items than a statement may have parameters (65,535).
 */
export function lockedAttentionIdsSql(lockedIds: readonly string[]): SQL {
  return sql`${attentionItems.id} = ANY(${sql.param([...lockedIds])}::text[])`;
}

/**
 * An approval item is served to its owner while the owner may review the
 * action through the approve and reject routes (agent-action-review-gate.ts),
 * under the owner's current role. Every read, count, mutation, emission,
 * delivery and backfill of an approval item goes through it.
 */
export function currentApprovalRecipientSql(userId: string | SQL, scope = EVERY_REVIEW_GATE_ACTION): SQL {
  return currentRoleReviewableActionSql(userId, scope);
}

/**
 * Outbound attention item: approval items never carry action params, and a
 * reply notice that cannot be tied to its reply carries no reply text.
 */
export function projectAttentionItem<T extends { metadata: unknown }>(item: T): T {
  const safe = withoutUnverifiableReplyText(item);
  if (!safe.metadata || typeof safe.metadata !== 'object' || !Object.hasOwn(safe.metadata, 'params')) return safe;
  const { params: _params, ...metadata } = safe.metadata as Record<string, unknown>;
  return { ...safe, metadata };
}

type ReaderItem = {
  link?: string | null;
  org_id: string; user_id: string; kind: string; source_type: string | null; source_id: string | null; title: string; body: string | null; metadata: unknown;
};

/** Whether the reader of each request's item is told what the request holds, under their role now. */
async function requestsTold(items: readonly ReaderItem[]): Promise<(item: ReaderItem) => boolean> {
  if (items.length === 0) return () => false;
  const readers = await db.select({ org_id: orgMembers.org_id, user_id: orgMembers.user_id, role: orgMembers.role }).from(orgMembers).where(and(
    inArray(orgMembers.org_id, [...new Set(items.map((item) => item.org_id))]),
    inArray(orgMembers.user_id, [...new Set(items.map((item) => item.user_id))]), eq(orgMembers.is_active, true)));
  const key = (item: { org_id: string; user_id: string }, actionId = '') => `${item.org_id} ${item.user_id} ${actionId}`;
  const roleOf = new Map(readers.map((reader) => [key(reader), reader.role]));
  const groups = new Map<string, { org_id: string; role: string; items: ReaderItem[] }>();
  for (const item of items) {
    const role = roleOf.get(key(item));
    if (!role) continue;
    const group = groups.get(`${item.org_id} ${role}`) ?? { org_id: item.org_id, role, items: [] };
    group.items.push(item);
    groups.set(`${item.org_id} ${role}`, group);
  }
  const told = new Set<string>();
  for (const { org_id, role, items: asked } of groups.values()) {
    const byReader = await previewContentByReader({ org_id, role },
      asked.map((item) => ({ reader_id: item.user_id, id: item.source_id! })));
    for (const [user_id, actionIds] of byReader) for (const actionId of actionIds) told.add(key({ org_id, user_id }, actionId));
  }
  return (item) => told.has(key(item, item.source_id!));
}

/**
 * M7 fix round 5 (read time): an approval item of a draft tool (a document,
 * note or canvas draft) shows its stored body only to the action's
 * requester, the item's reader being its `user_id`; anyone else (a fallback
 * owner or admin, an assigned reviewer) reads DOCUMENT_DRAFT_ITEM_BODY. This
 * covers items raised before fix round 4 named a draft to its reviewer, with
 * no data migration. A create_document item says that body to everyone
 * (fix round 2), and so does an item whose action is gone.
 *
 * The body of every other request is in its words. A reader who is not told
 * what the action holds (lib/action-content.ts) gets the kind of action
 * instead. `told`: the actions the one reader of all these items is told in
 * full, where the caller has asked already.
 */
export async function withReaderDraftItemBodies<T extends ReaderItem>(items: readonly T[], told?: ReadonlySet<string>): Promise<T[]> {
  const approvals = items.filter((item) => item.kind === 'approval' && item.source_type === 'agent_action' && typeof item.source_id === 'string');
  if (approvals.length === 0) return [...items];
  const ids = [...new Set(approvals.map((item) => item.source_id as string))];
  const orgIds = [...new Set(approvals.map((item) => item.org_id))];
  const actions = await db.select({ id: agentActions.id, org_id: agentActions.org_id, action: agentActions.action, user_id: agentActions.user_id })
    .from(agentActions)
    .where(and(inArray(agentActions.id, ids), inArray(agentActions.org_id, orgIds)))
    .catch(() => {
      console.warn('[attention] approval lookup failed, withholding previews');
      return [];
    });
  const byId = new Map(actions.map((action) => [action.id, action]));
  const kindOf = (action: { action: string }) => action.action.replaceAll('_', ' ');
  // Even an item with no body can have a chat link naming a cited message.
  const toCheck = approvals.filter((item) => {
    const action = byId.get(item.source_id as string);
    if (!action || action.org_id !== item.org_id) return false;
    if (item.link?.startsWith('/chat?')) return true;
    return action.action !== 'edit_document'
      && !isDraftTextAction(action.action) && item.body !== null && item.body !== kindOf(action);
  });
  const toldTo = told ? (item: ReaderItem) => told.has(item.source_id!) : await requestsTold(toCheck).catch(() => {
    console.warn('[attention] approval visibility check failed, withholding previews');
    return () => false;
  });
  const withheld = new Set<ReaderItem>(toCheck.filter((item) => !toldTo(item)));
  return items.map((item) => {
    if (item.kind !== 'approval' || item.source_type !== 'agent_action' || typeof item.source_id !== 'string') return item;
    const action = byId.get(item.source_id);
    const named = objectMetadata(item.metadata).action;
    const hide = !action || action.org_id !== item.org_id || withheld.has(item);
    if (hide && item.link?.startsWith('/chat?')) {
      item = { ...item, link: `/inbox?lane=needs_you&action=${encodeURIComponent(item.source_id)}` };
    }
    if (!action || action.org_id !== item.org_id) {
      if (isDraftTextAction(named)) return { ...item, body: DOCUMENT_DRAFT_ITEM_BODY };
      return { ...item, body: null };
    }
    // M7 consult O-F4: an edit's summary only for its asker.
    if (action.action === 'edit_document') return action.user_id === item.user_id ? item : { ...item, body: EDIT_SUMMARY_HIDDEN };
    if (hide && !isDraftTextAction(action.action)) return { ...item, body: kindOf(action) };
    if (!isDraftTextAction(action.action)) return item;
    const hidden = action.action === DOCUMENT_DRAFT_ACTION || documentTextHiddenFrom(action, item.user_id);
    return hidden ? { ...item, body: DOCUMENT_DRAFT_ITEM_BODY } : item;
  });
}

/**
 * Outbound attention items for their reader: projectAttentionItem, after the
 * draft-body rule (fix round 5) and, for a request's item, the requester's id
 * and guest flag only for a reader who can see them (owner review (c)). Last,
 * a mention stored in a body as `[[deft:kind:id]]` is shown as the name that
 * reader may be told, or as its kind (lib/mention-preview-text.ts). `told`: as
 * for withReaderDraftItemBodies.
 */
export async function projectAttentionItemsForReader<T extends ReaderItem>(items: readonly T[], told?: ReadonlySet<string>): Promise<T[]> {
  return withMentionNames((await withoutUnreadablePreps(await withoutHiddenRequesters(await withReaderDraftItemBodies(items, told)))).map(projectAttentionItem));
}

type LegacyNotification = typeof notifications.$inferSelect;
type AgentAction = typeof agentActions.$inferSelect;

function objectMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function metadataString(metadata: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function notificationPriority(notification: LegacyNotification): AttentionPriority {
  const metadata = objectMetadata(notification.metadata);
  const explicit = metadataString(metadata, 'attention_priority', 'priority', 'urgency');
  if (explicit && ['critical', 'high', 'normal', 'low'].includes(explicit)) {
    return explicit as AttentionPriority;
  }
  if (notification.type === 'huddle_started') return 'critical';
  if (notification.type === 'blocked') return 'high';
  if (notification.type === 'reminder') return 'high';
  return 'normal';
}

function sourceFromLink(link: string | null): { messageId: string | null; spaceId: string | null } {
  if (!link) return { messageId: null, spaceId: null };
  try {
    const parsed = new URL(link, 'https://deft.local');
    const oldSpaceMatch = parsed.pathname.match(/^\/spaces\/([^/]+)$/);
    return {
      messageId: parsed.searchParams.get('message'),
      spaceId: parsed.searchParams.get('space') ?? (oldSpaceMatch?.[1] ? decodeURIComponent(oldSpaceMatch[1]) : null),
    };
  } catch {
    return { messageId: null, spaceId: null };
  }
}

export function notificationToAttentionDraft(notification: LegacyNotification): AttentionDraft {
  const metadata = objectMetadata(notification.metadata);
  const nativeDeliveryId = metadataString(metadata, 'native_mention_delivery_id');
  if (nativeDeliveryId) return {
    orgId: notification.org_id, userId: notification.user_id, kind: 'mention',
    lane: 'needs_you', priority: 'normal', dedupeKey: `native-mention:${nativeDeliveryId}`,
    sourceType: 'native_mention', sourceId: nativeDeliveryId,
    sourceEventId: `native-mention:${nativeDeliveryId}`, title: notification.title,
    body: notification.body, link: notification.link, metadata,
    occurredAt: notification.created_at,
  };
  const linkedSource = sourceFromLink(notification.link);
  const taskId = metadataString(metadata, 'task_id', 'taskId');
  const messageId = metadataString(metadata, 'message_id', 'messageId', 'source_message_id') ?? linkedSource.messageId;
  const eventId = metadataString(metadata, 'event_id', 'eventId', 'reminder_id');
  const wikiPageId = metadataString(metadata, 'page_id', 'wiki_page_id');
  const spaceId = metadataString(metadata, 'space_id', 'spaceId') ?? linkedSource.spaceId;
  const explicitDedupe = metadataString(metadata, 'attention_dedupe_key', 'dedupe_key');

  let lane: AttentionLane = 'updates';
  let kind = String(notification.type);
  let sourceType: AttentionSourceType = 'notification';
  let sourceId = notification.id;
  let dedupeKey = explicitDedupe ?? `notification:${notification.id}`;
  let body = notification.body;

  // Widened: the document kinds exist only through upgrade SQL (lib/notification-types.ts).
  switch (notification.type as AnyNotificationType) {
    case 'mention':
      lane = 'needs_you';
      sourceType = 'message';
      sourceId = messageId ?? notification.id;
      dedupeKey = explicitDedupe ?? `mention:${sourceId}`;
      // In a task or a comment on one: the notice's own rule asks for the task (native-mention-visibility.ts). The entry
      // says who and where, as that of a name picked from the list, and none of the words.
      if (!messageId && taskId) {
        sourceType = 'notification';
        body = null;
      }
      // In an update of a project: no message either. The notice's own rule asks who may read the updates.
      if (!messageId && metadataString(metadata, 'project_update_id')) sourceType = 'notification';
      break;
    case 'message':
      lane = metadata.action_required === true || metadata.is_direct_message !== false ? 'needs_you' : 'updates';
      sourceType = 'message';
      sourceId = messageId ?? notification.id;
      dedupeKey = explicitDedupe ?? `message:${sourceId}`;
      break;
    case 'task_assigned':
      lane = 'needs_you';
      sourceType = 'task';
      sourceId = taskId ?? notification.id;
      dedupeKey = explicitDedupe ?? `task-assigned:${sourceId}`;
      break;
    case 'task_updated':
    case 'task':
      lane = 'updates';
      sourceType = 'task';
      sourceId = taskId ?? notification.id;
      dedupeKey = explicitDedupe ?? `task-update:${sourceId}`;
      // A sign-off (lib/task-sign-offs.ts) is an item of its own: another change of the task does not close it.
      if (metadataString(metadata, 'sign_off_id')) {
        lane = metadata.action_required === true ? 'needs_you' : 'updates';
        sourceType = 'task_sign_off';
        sourceId = metadataString(metadata, 'sign_off_id')!;
      }
      break;
    case 'blocked':
      lane = 'needs_you';
      sourceType = 'task';
      sourceId = taskId ?? notification.id;
      dedupeKey = explicitDedupe ?? `task-blocked:${sourceId}`;
      break;
    case 'agent_suggestion': {
      const nudge = metadataString(metadata, 'nudge_type') ?? 'suggestion';
      lane = ['overdue', 'blocked', 'stalled'].includes(nudge) ? 'needs_you' : 'updates';
      sourceType = taskId ? 'task' : 'agent';
      sourceId = taskId ?? notification.id;
      dedupeKey = explicitDedupe ?? `agent-suggestion:${nudge}:${sourceId}`;
      break;
    }
    case 'reminder':
      lane = 'needs_you';
      sourceType = 'calendar';
      sourceId = eventId ?? notification.id;
      dedupeKey = explicitDedupe ?? `reminder:${sourceId}`;
      break;
    case 'huddle_started':
      lane = 'needs_you';
      sourceType = 'space';
      sourceId = spaceId ?? notification.id;
      dedupeKey = explicitDedupe ?? `huddle:${sourceId}`;
      break;
    case 'cross_reference':
      sourceType = taskId ? 'task' : 'cross_reference';
      sourceId = taskId ?? notification.id;
      dedupeKey = explicitDedupe ?? `cross-reference:${sourceId}`;
      break;
    case 'wiki_update':
      sourceType = 'wiki_page';
      sourceId = wikiPageId ?? notification.id;
      dedupeKey = explicitDedupe ?? `wiki-update:${sourceId}`;
      break;
    case 'system': {
      lane = metadata.action_required === true ? 'needs_you' : 'updates';
      // An agent's edit suggestion that expired (lib/document-suggestions.ts),
      // as A5 stored it before B4 gave it its own type (below): a document
      // item, shown only while the reader can open the document: its title
      // names it.
      const expiredDocumentId = metadata.subtype === EXPIRED_SUGGESTION_SUBTYPE ? metadataString(metadata, 'document_id') : null;
      if (expiredDocumentId) {
        lane = 'updates';
        sourceType = 'document';
        sourceId = expiredDocumentId;
      }
      break;
    }
    case 'document_suggestion_expired': {
      // An agent's edit suggestion that expired (B4): the same document item
      // as the `system` subtype above, in Updates, keyed by the notice's own
      // key. Naming no document, it stays a notification item.
      const expiredDocumentId = metadataString(metadata, 'document_id');
      if (expiredDocumentId) {
        sourceType = 'document';
        sourceId = expiredDocumentId;
      }
      break;
    }
    case 'document_shared': {
      // A document shared with the reader (F9) is a document item, shown only
      // while they can open it. A drive shared with them (F4, F6: drive_id and
      // no document) stays a notification item, under the notification rule.
      const documentId = metadataString(metadata, 'document_id');
      if (documentId) {
        sourceType = 'document';
        sourceId = documentId;
        dedupeKey = explicitDedupe ?? `document_shared:${documentId}:${notification.user_id}`;
      }
      break;
    }
    case 'document_access_request': {
      // A request for access (B3). A reviewer's notice is a
      // document_access_request item in Needs you, one per request and
      // reviewer, shown only while the request is pending and they can edit
      // the document. The key is always computed. The requester's decline
      // notice names no document: it stays a notification item, in Updates.
      const requestId = metadataString(metadata, 'access_request_id');
      if (metadata.subtype === 'access_request' && requestId) {
        lane = 'needs_you';
        sourceType = 'document_access_request';
        sourceId = requestId;
        dedupeKey = `document_access_request:${requestId}:${notification.user_id}`;
      }
      break;
    }
    case 'document_comment':
    case 'document_mention': {
      // A comment on a document, or a mention in one (S2): a document item,
      // shown only while the reader can open it. A comment's notices collapse
      // into one item per thread and person; a mention keys on its thread, or
      // on the document when it is in the document's body (S3). The key is
      // always computed: an explicit dedupe key in the metadata is ignored, so
      // no notice can collapse other threads or documents into its item.
      // Naming no document, it stays a notification item, under the
      // notification rule.
      const documentId = metadataString(metadata, 'document_id');
      if (documentId) {
        const type = notification.type as AnyNotificationType;
        if (type === 'document_mention') lane = 'needs_you';
        sourceType = 'document';
        sourceId = documentId;
        dedupeKey = `${type}:${metadataString(metadata, 'comment_id') ?? documentId}:${notification.user_id}`;
      }
      break;
    }
  }

  return {
    orgId: notification.org_id,
    userId: notification.user_id,
    kind,
    lane,
    priority: notificationPriority(notification),
    dedupeKey,
    sourceType,
    sourceId,
    sourceEventId: `notification:${notification.id}`,
    title: notification.title,
    body,
    link: notification.link,
    metadata: { ...metadata, legacy_notification_id: notification.id },
    occurredAt: notification.created_at,
  };
}

function approvalActionLabel(action: AgentAction, userId: string): string {
  if (isModuleGovernedWriteActionName(action.action) && action.action !== APP_REMINDER_ACTION) return action.action.replaceAll('_', ' ');
  // M7 fix round 2 (I3): a document draft's item never carries its title.
  if (action.action === DOCUMENT_DRAFT_ACTION) return DOCUMENT_DRAFT_ITEM_BODY;
  // M7 fix round 4: a note or canvas draft's title or text only on the item of
  // the person who asked; a fallback reviewer's item names nothing.
  if (documentTextHiddenFrom(action, userId)) return DOCUMENT_DRAFT_ITEM_BODY;
  // M7 consult O-F4: an edit's summary only on its asker's item.
  if (action.action === 'edit_document' && action.user_id !== userId) return EDIT_SUMMARY_HIDDEN;
  const params = objectMetadata(action.params);
  return metadataString(params, 'summary', 'title', 'task_title', 'page_title', 'content')
    ?? action.action.replaceAll('_', ' ');
}

export function approvalToAttentionDraft(action: AgentAction, userId: string): AttentionDraft {
  const params = objectMetadata(action.params);
  const sourceSpaceId = metadataString(params, 'source_space_id', 'origin_space_id', 'space_id')
    ?? action.conversation_id;
  const sourceMessageId = metadataString(params, 'source_message_id') ?? action.message_id;
  const destructive = isDestructiveAction(action.action, action.params);
  // Its reviewer need not be in the room it was asked in.
  const link = sourceSpaceId && action.action !== APP_REMINDER_ACTION
    ? `/chat?space=${encodeURIComponent(sourceSpaceId)}${sourceMessageId ? `&message=${encodeURIComponent(sourceMessageId)}` : ''}`
    : `/inbox?lane=needs_you&action=${encodeURIComponent(action.id)}`;
  return {
    orgId: action.org_id,
    userId,
    kind: 'approval',
    lane: 'needs_you',
    priority: destructive || action.approval_tier === 'full' ? 'high' : 'normal',
    dedupeKey: `approval:${action.id}`,
    sourceType: 'agent_action',
    sourceId: action.id,
    sourceEventId: `approval-requested:${action.id}`,
    title: action.action === APP_REMINDER_ACTION ? 'Review a reminder for an app' : `Review ${action.action.replaceAll('_', ' ')}`,
    body: approvalActionLabel(action, userId),
    link,
    metadata: {
      action_id: action.id,
      action: action.action,
      approval_tier: action.approval_tier,
      agent_employee_id: action.agent_employee_id,
      source: action.source,
    },
    occurredAt: action.created_at,
  };
}

/** Emit only to an owner who may still open the item; never with action params. */
export async function emitAttention(event: 'attention:new' | 'attention:updated', item: typeof attentionItems.$inferSelect) {
  try {
    const current = await loadVisibleAttentionSnapshot(item);
    if (!current) return;
    // M7 fix round 5: a draft's item body only for its requester.
    const [shown] = await projectAttentionItemsForReader([current]);
    emitToUser(current.org_id, current.user_id, event, shown);
  } catch (error) {
    console.warn('[attention] realtime delivery skipped:');
  }
}

/** The item this source event already raised for the user (null: raised, the item gone); undefined when it has not. */
async function raisedAttentionItem(draft: AttentionDraft, executor: Pick<typeof db, 'select'>) {
  const [existingEvent] = await executor
    .select({ attention_item_id: attentionEvents.attention_item_id })
    .from(attentionEvents)
    .where(and(
      eq(attentionEvents.org_id, draft.orgId),
      eq(attentionEvents.user_id, draft.userId),
      eq(attentionEvents.source_event_id, draft.sourceEventId),
      eq(attentionEvents.event_type, 'source_event'),
    ))
    .limit(1);
  if (!existingEvent) return undefined;
  const [existingItem] = await executor
    .select()
    .from(attentionItems)
    .where(eq(attentionItems.id, existingEvent.attention_item_id))
    .limit(1);
  return existingItem ?? null;
}

/**
 * A thread has one entry for all its replies (thread-reply-notifications.ts,
 * message-alerts.ts), which shows the latest. Reads, for the drafts of thread
 * replies, which was posted later, and the entries that already show a later
 * one: such an entry is not changed back, nor opened again once read. An entry
 * whose reply was deleted shows nothing, so it is free to take.
 */
async function threadReplyOrder(drafts: readonly AttentionDraft[], executor: Pick<typeof db, 'select'>) {
  const replies = drafts.filter((draft) => draft.sourceType === 'message'
    && /^(?:mention|thread):/.test(draft.dedupeKey) && !draft.dedupeKey.endsWith(`:${draft.sourceId}`));
  if (replies.length === 0) return { isLater: () => false, shownLater: () => undefined };
  const orgIds = [...new Set(replies.map((draft) => draft.orgId))];
  const entries = await executor.select().from(attentionItems).where(and(
    inArray(attentionItems.org_id, orgIds),
    inArray(attentionItems.user_id, [...new Set(replies.map((draft) => draft.userId))]),
    inArray(attentionItems.dedupe_key, [...new Set(replies.map((draft) => draft.dedupeKey))]),
    eq(attentionItems.source_type, 'message'),
  ));
  const messageIds = new Set([...replies.map((draft) => draft.sourceId), ...entries.map((entry) => entry.source_id)]);
  const posted = await executor.select({ id: messages.id, is_deleted: messages.is_deleted }).from(messages)
    .where(and(inArray(messages.org_id, orgIds), inArray(messages.id, [...messageIds])))
    .orderBy(messages.created_at, messages.id);
  const place = new Map(posted.map((message, at) => [message.id, at]));
  const deleted = new Set(posted.filter((message) => message.is_deleted).map((message) => message.id));
  const entryOf = new Map(entries.map((entry) => [`${entry.org_id}\u0000${entry.user_id}\u0000${entry.dedupe_key}`, entry]));
  /** Whether message `id` was posted after the draft's own, and is still there. */
  const isLater = (id: string, draft: AttentionDraft): boolean =>
    !deleted.has(id) && (place.get(id) ?? -1) > (place.get(draft.sourceId) ?? Infinity);
  const shownLater = (draft: AttentionDraft): typeof attentionItems.$inferSelect | undefined => {
    const entry = entryOf.get(draftIdentity(draft));
    return entry && isLater(entry.source_id, draft) ? entry : undefined;
  };
  return { isLater, shownLater };
}

/** Counts events on an entry that goes on showing a later one. */
async function countEarlierReplies(item: { id: string; org_id: string }, count: number, executor: Pick<typeof db, 'update'>): Promise<void> {
  await executor.update(attentionItems).set({ event_count: sql`${attentionItems.event_count} + ${count}` })
    .where(and(eq(attentionItems.id, item.id), eq(attentionItems.org_id, item.org_id)));
}

/** The record that this source event is on that item, so it is never raised twice. */
function sourceEventOf(draft: AttentionDraft, itemId: string): typeof attentionEvents.$inferInsert {
  return {
    org_id: draft.orgId,
    attention_item_id: itemId,
    user_id: draft.userId,
    event_type: 'source_event',
    source_event_id: draft.sourceEventId,
    payload: { source_type: draft.sourceType, source_id: draft.sourceId },
  };
}

export async function upsertAttentionItem(
  draft: AttentionDraft,
  options: { deliver?: boolean; executor?: Pick<typeof db, 'select' | 'insert' | 'update'>;
    afterCommit?: (effect: () => Promise<void>) => void } = {},
): Promise<typeof attentionItems.$inferSelect | null> {
  const executor = options.executor ?? db;
  const raised = await raisedAttentionItem(draft, executor);
  if (raised !== undefined) return raised;

  const later = (await threadReplyOrder([draft], executor)).shownLater(draft);
  if (later) {
    await countEarlierReplies(later, 1, executor);
    await executor.insert(attentionEvents).values(sourceEventOf(draft, later.id)).onConflictDoNothing();
    return later;
  }

  const now = draft.occurredAt ?? new Date();
  const [item] = await executor
    .insert(attentionItems)
    .values({
      org_id: draft.orgId,
      user_id: draft.userId,
      kind: draft.kind,
      lane: draft.lane,
      priority: draft.priority,
      state: 'open_unseen',
      dedupe_key: draft.dedupeKey,
      source_type: draft.sourceType,
      source_id: draft.sourceId,
      source_event_id: draft.sourceEventId,
      title: draft.title,
      body: draft.body ?? null,
      link: draft.link ?? null,
      metadata: draft.metadata ?? {},
      due_at: draft.dueAt ?? null,
      urgent_at: draft.urgentAt ?? null,
      last_event_at: now,
    })
    .onConflictDoUpdate({
      target: [attentionItems.org_id, attentionItems.user_id, attentionItems.dedupe_key],
      set: {
        kind: draft.kind,
        lane: draft.lane,
        priority: draft.priority,
        state: 'open_unseen',
        source_type: draft.sourceType,
        source_id: draft.sourceId,
        source_event_id: draft.sourceEventId,
        title: draft.title,
        body: draft.body ?? null,
        link: draft.link ?? null,
        metadata: draft.metadata ?? {},
        due_at: draft.dueAt ?? null,
        urgent_at: draft.urgentAt ?? null,
        last_event_at: now,
        event_count: sql`${attentionItems.event_count} + 1`,
        version: sql`${attentionItems.version} + 1`,
        seen_at: null,
        acknowledged_at: null,
        snoozed_until: null,
        resolved_at: null,
        resolution: null,
        updated_at: new Date(),
      },
    })
    .returning();
  if (!item) return null;

  await executor
    .insert(attentionEvents)
    .values(sourceEventOf(draft, item.id))
    .onConflictDoNothing();

  const deliver = async () => {
    await emitAttention(item.event_count > 1 ? 'attention:updated' : 'attention:new', item);
    if (options.deliver !== false) {
      try {
        await scheduleAttentionDelivery(item);
      } catch (error) {
        console.warn('[attention] push scheduling failed:');
      }
    }
  };
  if (options.afterCommit) options.afterCommit(deliver); else await deliver();
  return item;
}

export async function syncNotificationToAttention(
  notification: LegacyNotification,
  options?: { deliver?: boolean },
) {
  const draft = notificationToAttentionDraft(notification);
  if (draft.sourceType === 'task' && draft.sourceId === notification.id && notification.link) {
    try {
      const parsed = new URL(notification.link, 'https://deft.local');
      const identifier = parsed.searchParams.get('task');
      const match = identifier?.match(/^([A-Z][A-Z0-9]+)-(\d+)$/);
      if (match) {
        const [task] = await db
          .select({ id: tasks.id })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(
            eq(tasks.org_id, notification.org_id),
            eq(projects.prefix, match[1]!),
            eq(tasks.number, Number(match[2])),
          ))
          .limit(1);
        if (task) {
          draft.sourceId = task.id;
          draft.dedupeKey = `${notification.type === 'task_assigned' ? 'task-assigned' : 'task-update'}:${task.id}`;
        }
      }
    } catch {
      // Legacy links without a parseable task target remain notification-backed.
    }
  }
  const [existingEvent] = await db.select({ itemId: attentionEvents.attention_item_id }).from(attentionEvents)
    .where(and(eq(attentionEvents.org_id, draft.orgId), eq(attentionEvents.user_id, draft.userId),
      eq(attentionEvents.source_event_id, draft.sourceEventId), eq(attentionEvents.event_type, 'source_event'))).limit(1);
  const effects: Array<() => Promise<void>> = [];
  const item = existingEvent
    ? await upsertAttentionItem(draft, { deliver: false })
    : await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, draft.userId)).for('no key update');
      return upsertAttentionItem(draft, { deliver: false, executor: tx, afterCommit: (effect) => effects.push(effect) });
    });
  for (const effect of effects) await effect();
  if (options?.deliver !== false && item) await scheduleVisibleNotificationItems([item]);
  return item;
}

function draftIdentity(draft: AttentionDraft) {
  return `${draft.orgId}\u0000${draft.userId}\u0000${draft.dedupeKey}`;
}

/** One recipient's event: two people, or two workspaces, may hold the same event id. */
function eventIdentity(orgId: string, userId: string, sourceEventId: string | null) {
  return `${orgId}\u0000${userId}\u0000${sourceEventId}`;
}

/**
 * Project freshly inserted notifications into attention with a bounded number
 * of queries. The single-item path remains the fallback for callers that need
 * legacy link resolution or isolated retries.
 */
export async function syncNotificationsToAttention(
  sourceNotifications: LegacyNotification[],
  options: { deliver?: boolean } = {},
) {
  if (sourceNotifications.length === 0) return [];
  const drafts = sourceNotifications.map(notificationToAttentionDraft);
  // Each recipient's own event, once: the first columns of attention_event_source_unique.
  const asked = [...new Map(drafts.map((draft) => [eventIdentity(draft.orgId, draft.userId, draft.sourceEventId), draft])).values()];
  const texts = (values: string[]) => sql`${sql.param(values)}::text[]`;

  // A back-fill can update several existing entries in a different order from
  // marking them seen. Retry only the transaction, before any delivery.
  const { projected, items } = await againAfterDeadlock(() => db.transaction(async (tx) => {
    // Serialize projection for a recipient with the single-item back-fill path.
    await tx.select({ id: users.id }).from(users)
      .where(inArray(users.id, drafts.map((draft) => draft.userId))).orderBy(users.id).for('no key update');
    const existingEvents = await tx
      .select({
        org_id: attentionEvents.org_id, user_id: attentionEvents.user_id,
        source_event_id: attentionEvents.source_event_id, attention_item_id: attentionEvents.attention_item_id,
      })
      .from(attentionEvents)
      .innerJoin(sql`unnest(${texts(asked.map((draft) => draft.orgId))}, ${texts(asked.map((draft) => draft.userId))},
        ${texts(asked.map((draft) => draft.sourceEventId))}) AS asked(org_id, user_id, source_event_id)`, and(
        eq(attentionEvents.org_id, sql`asked.org_id`),
        eq(attentionEvents.user_id, sql`asked.user_id`),
        eq(attentionEvents.source_event_id, sql`asked.source_event_id`),
        eq(attentionEvents.event_type, 'source_event'),
      ));
    const alreadyProjected = new Set(existingEvents.map((event) => eventIdentity(event.org_id, event.user_id, event.source_event_id)));
    const pendingDrafts = drafts.filter((draft) => !alreadyProjected.has(eventIdentity(draft.orgId, draft.userId, draft.sourceEventId)));
    const existingItems = existingEvents.length ? await tx.select().from(attentionItems)
      .where(and(inArray(attentionItems.org_id, drafts.map((draft) => draft.orgId)),
        inArray(attentionItems.id, existingEvents.map((event) => event.attention_item_id)))) : [];
    if (pendingDrafts.length === 0) return { projected: [], items: existingItems };

    const order = await threadReplyOrder(pendingDrafts, tx);
    const grouped = new Map<string, { draft: AttentionDraft; eventCount: number }>();
    for (const draft of pendingDrafts) {
      const key = draftIdentity(draft);
      const existing = grouped.get(key);
      grouped.set(key, {
        draft: existing && order.isLater(existing.draft.sourceId, draft) ? existing.draft : draft,
        eventCount: (existing?.eventCount ?? 0) + 1,
      });
    }
    // Entries that show a later reply already: these replies are recorded on them, nothing else changes.
    const itemIdByIdentity = new Map<string, string>();
    for (const [key, { draft, eventCount }] of grouped) {
      const later = order.shownLater(draft);
      if (!later) continue;
      await countEarlierReplies(later, eventCount, tx);
      itemIdByIdentity.set(key, later.id);
      grouped.delete(key);
    }

    const projected = grouped.size === 0 ? [] : await tx
      .insert(attentionItems)
      .values(Array.from(grouped.values()).map(({ draft, eventCount }) => ({
        org_id: draft.orgId,
        user_id: draft.userId,
        kind: draft.kind,
        lane: draft.lane,
        priority: draft.priority,
        state: 'open_unseen',
        dedupe_key: draft.dedupeKey,
        source_type: draft.sourceType,
        source_id: draft.sourceId,
        source_event_id: draft.sourceEventId,
        title: draft.title,
        body: draft.body ?? null,
        link: draft.link ?? null,
        metadata: draft.metadata ?? {},
        due_at: draft.dueAt ?? null,
        urgent_at: draft.urgentAt ?? null,
        last_event_at: draft.occurredAt ?? new Date(),
        event_count: eventCount,
      })))
      .onConflictDoUpdate({
        target: [attentionItems.org_id, attentionItems.user_id, attentionItems.dedupe_key],
        set: {
          kind: sql`excluded.kind`,
          lane: sql`excluded.lane`,
          priority: sql`excluded.priority`,
          state: 'open_unseen',
          source_type: sql`excluded.source_type`,
          source_id: sql`excluded.source_id`,
          source_event_id: sql`excluded.source_event_id`,
          title: sql`excluded.title`,
          body: sql`excluded.body`,
          link: sql`excluded.link`,
          metadata: sql`excluded.metadata`,
          due_at: sql`excluded.due_at`,
          urgent_at: sql`excluded.urgent_at`,
          last_event_at: sql`excluded.last_event_at`,
          event_count: sql`${attentionItems.event_count} + excluded.event_count`,
          version: sql`${attentionItems.version} + 1`,
          seen_at: null,
          acknowledged_at: null,
          snoozed_until: null,
          resolved_at: null,
          resolution: null,
          updated_at: new Date(),
        },
      })
      .returning();
    for (const item of projected) itemIdByIdentity.set(`${item.org_id}\u0000${item.user_id}\u0000${item.dedupe_key}`, item.id);

    await tx
      .insert(attentionEvents)
      .values(pendingDrafts.map((draft) => sourceEventOf(draft, itemIdByIdentity.get(draftIdentity(draft))!)))
      .onConflictDoNothing();

    const projectedIds = new Set(projected.map((item) => item.id));
    return { projected, items: [...projected, ...existingItems.filter((item) => !projectedIds.has(item.id))] };
  }));

  const visible = await filterVisibleAttentionItemsForDelivery(items).catch((error) => {
    console.warn('[attention] visibility check failed:');
    return [];
  });
  const projectedIds = new Set(projected.map((item) => item.id));
  // M7 fix round 5: a draft's item body only for its requester.
  const shownItems = await projectAttentionItemsForReader(visible.filter((item) => projectedIds.has(item.id))).catch((error) => {
    console.warn('[attention] draft item projection failed; skipping realtime delivery');
    return [];
  });
  for (const item of shownItems) {
    emitToUser(item.org_id, item.user_id, item.event_count > 1 ? 'attention:updated' : 'attention:new', item);
  }
  if (options.deliver !== false) {
    await scheduleAttentionDeliveries(visible).catch((error) => {
      console.warn('[attention] push scheduling failed:');
      return [];
    });
  }
  return projected;
}

async function scheduleVisibleNotificationItems(items: Array<typeof attentionItems.$inferSelect>) {
  await filterVisibleAttentionItemsForDelivery(items).then(scheduleAttentionDeliveries).catch((error) => {
    console.warn('[attention] push scheduling failed:');
  });
}

/**
 * Of `items`, just made for any number of people, the current rows their
 * owners may see: each row is checked for its own `user_id`, all in one
 * statement, which plans only the checks these rows need
 * (readAttentionWithSourceTypes). A row that changed since the version named is left out.
 */
export async function filterVisibleAttentionItemsForDelivery(items: Array<{ id: string; org_id: string; user_id: string; version?: number }>) {
  if (items.length === 0) return [];
  const theseRows = lockedAttentionIdsSql(items.map((item) => item.id));
  const rows = await readAttentionWithSourceTypes(theseRows, async (tx, scope) => scope.types.length === 0 ? []
    : tx.select().from(attentionItems).where(and(theseRows, visibleAttentionCondition(sql`${attentionItems.user_id}`, scope))));
  const visible = new Map(rows.map((row) => [row.id, row]));
  return items.flatMap((item) => {
    const row = visible.get(item.id);
    return row && row.org_id === item.org_id && row.user_id === item.user_id && (item.version === undefined || row.version === item.version) ? [row] : [];
  });
}

/**
 * Of `items`, the ids of those that name a spreadsheet, while spreadsheets are switched off
 * (`DEFT_SHEETS_ENABLED=false`); none while they are on. The access rule hides every spreadsheet then
 * (lib/document-access-sql.ts), so these items are hidden too, but nobody lost anything: the cleanup below
 * leaves them as they are, and they show again once the switch is on. A person who did lose the spreadsheet
 * meanwhile is cleaned up by the first read after that.
 *
 * An item names a document three ways: a "shared with you" item by its source, a request for access by the
 * request's document, and a notice by `metadata.document_id` (the same three the access rules above read).
 */
async function itemsNamingSwitchedOffSpreadsheets(items: ReadonlyArray<{ id: string }>): Promise<Set<string>> {
  if (sheetsEnabled() || items.length === 0) return new Set();
  const rows = await db.select({ id: attentionItems.id }).from(attentionItems).where(and(
    inArray(attentionItems.id, items.map((item) => item.id)),
    sql`EXISTS (SELECT 1 FROM documents switched_off_doc
      WHERE switched_off_doc.org_id = ${attentionItems.org_id} AND switched_off_doc.kind = 'spreadsheet'
        AND switched_off_doc.id IN (
          CASE WHEN ${attentionItems.source_type} = 'document' THEN ${attentionItems.source_id} END,
          (SELECT switched_off_request.document_id FROM document_access_requests switched_off_request
            WHERE ${attentionItems.source_type} = 'document_access_request'
              AND switched_off_request.id = ${attentionItems.source_id}
              AND switched_off_request.org_id = ${attentionItems.org_id}),
          ${attentionItems.metadata}->>'document_id'))`,
  ));
  return new Set(rows.map((row) => row.id));
}

/**
 * The rows `userId` may still see, each with its current stored row; a row
 * hidden or changed since it was read is left out. Hidden rows are resolved
 * as below, but only those named in `options.resolve` when it is given: the
 * rest are checked only, never written.
 */
export async function filterVisibleAttentionItems<T extends typeof attentionItems.$inferSelect>(
  userId: string,
  rows: T[],
  options: { resolve?: ReadonlySet<string> } = {},
): Promise<T[]> {
  if (rows.length === 0) return [];
  // The rows' types and approval kinds read on the snapshot the check runs on,
  // so it plans only their rules (readAttentionWithSourceTypes).
  const theseRows = and(inArray(attentionItems.id, rows.map((item) => item.id)), eq(attentionItems.user_id, userId));
  const readVisible = () => readAttentionWithSourceTypes(theseRows, (tx, sourceTypes) => tx.select().from(attentionItems)
    .where(and(theseRows, visibleAttentionCondition(userId, sourceTypes))));
  const visible = await readVisible();
  const allowed = new Set(visible.map((item) => item.id));
  const hidden = rows.filter((item) => !allowed.has(item.id) && (!options.resolve || options.resolve.has(item.id)));
  // Keep existing approvals held back while their reviewer lacks authority;
  // missing sources are resolved, as are inaccessible message/notification sources.
  const actionIds = hidden.filter((item) => item.source_type === 'agent_action').map((item) => item.source_id);
  const knownActions = actionIds.length ? await db.select({ id: agentActions.id }).from(agentActions)
    .where(inArray(agentActions.id, actionIds)) : [];
  const existingActions = new Set(knownActions.map((item) => item.id));
  // A switch that is off is not a lost grant: an item naming a spreadsheet stays stored as it is while Sheets is off.
  const switchedOff = await itemsNamingSwitchedOffSpreadsheets(hidden);
  // An item about a sign-off stays as well: it shows again when the task is restored or its text is as it was.
  const inaccessible = hidden.filter((item) => !switchedOff.has(item.id) && item.source_type !== 'task_sign_off'
    && (item.source_type !== 'agent_action' || !existingActions.has(item.source_id)));
  for (const item of inaccessible) {
    await transitionAttentionItem({
      orgId: item.org_id,
      userId: item.user_id,
      itemId: item.id,
      state: 'resolved',
      resolution: 'source_access_removed',
      actorUserId: userId,
      expectedVersion: item.version,
    });
  }
  const finalRows = hidden.length ? await readVisible() : visible;
  const currentById = new Map(finalRows.map((item) => [item.id, item]));
  // A thread can reuse its id for a newer reply while this read is in flight.
  // Drop stale snapshots without resolving the newly visible replacement.
  return rows.flatMap((item) => {
    const current = currentById.get(item.id);
    return current?.version === item.version ? [{ ...item, ...current }] : [];
  });
}

async function loadVisibleAttentionSnapshot(item: { id: string; org_id: string; user_id: string; version?: number }) {
  const thisVersion = and(
    eq(attentionItems.id, item.id), eq(attentionItems.org_id, item.org_id), eq(attentionItems.user_id, item.user_id),
    item.version === undefined ? undefined : eq(attentionItems.version, item.version),
  );
  const [row] = await readAttentionWithSourceTypes(thisVersion, async (tx, scope) => scope.types.length === 0 ? []
    : tx.select().from(attentionItems).where(and(thisVersion, visibleAttentionCondition(item.user_id, scope))).limit(1));
  return row;
}

/** Whether this version (with none, the item as it is) is still readable, including immediately before a push. */
export async function attentionItemStillVisible(item: { id: string; org_id: string; user_id: string; version: number | undefined; source_type: string }) {
  const row = await loadVisibleAttentionSnapshot(item);
  return Boolean(row);
}

let approvalSweepCursor = '';

/**
 * Resolves, in one bounded statement, open approval items whose owner can no
 * longer review the action, re-checking that inside the update.
 */
export async function resolveApprovalItemsWithoutReviewer(limit = 500) {
  const openStates: AttentionState[] = ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'];
  const withoutReviewer = and(
    eq(attentionItems.source_type, 'agent_action'),
    inArray(attentionItems.state, openStates),
    sql`NOT EXISTS (SELECT 1 FROM ${agentActions} WHERE ${agentActions.id} = ${attentionItems.source_id}
      AND ${agentActions.org_id} = ${attentionItems.org_id}
      AND ${currentApprovalRecipientSql(sql`${attentionItems.user_id}`)})`,
  );
  const now = new Date();
  // Each pass checks the next `limit` open approval items by id, so the work
  // per pass is bounded and every item is reached across passes.
  const batch = db.select({ id: attentionItems.id }).from(attentionItems).where(and(
    eq(attentionItems.source_type, 'agent_action'),
    inArray(attentionItems.state, openStates),
    sql`${attentionItems.id} > ${approvalSweepCursor}`,
  )).orderBy(attentionItems.id).limit(limit);
  const scanned = await batch;
  approvalSweepCursor = scanned.length === limit ? scanned[scanned.length - 1]!.id : '';
  if (scanned.length === 0) return 0;
  const resolved = await db.update(attentionItems).set({
    state: 'resolved',
    seen_at: sql`COALESCE(${attentionItems.seen_at}, ${now})`,
    snoozed_until: null,
    resolved_at: now,
    resolution: 'source_access_removed',
    // M7 fix round 3 (I3): a document draft's item names nothing once its reviewer loses it, in this same statement.
    body: draftItemBodySql(),
    version: sql`${attentionItems.version} + 1`,
    updated_at: now,
  }).where(and(inArray(attentionItems.id, scanned.map((row) => row.id)), withoutReviewer))
    .returning({ id: attentionItems.id, org_id: attentionItems.org_id, user_id: attentionItems.user_id, version: attentionItems.version });
  if (resolved.length > 0) {
    await db.insert(attentionEvents).values(resolved.map((item) => ({
      org_id: item.org_id,
      attention_item_id: item.id,
      user_id: item.user_id,
      event_type: 'resolved',
      source_event_id: `transition:${item.id}:${item.version}:resolved:${now.getTime()}`,
      actor_user_id: item.user_id,
      payload: { resolution: 'source_access_removed', snoozed_until: null },
    })));
  }
  return resolved.length;
}

/**
 * The users who review a pending action, as approver assignments. Existing
 * assignments count when they name one of the action's reviewers; without
 * one, the reviewers are assigned.
 */
export async function ensureActionApprovers(action: AgentAction, knownReviewers?: string[]): Promise<string[]> {
  const reviewers = knownReviewers ?? (await loadActionReviewers([action])).get(action.id) ?? [];
  const explicit = (await db
    .select({
      user_id: agentActionApprovers.user_id,
      decision: agentActionApprovers.decision,
    })
    .from(agentActionApprovers)
    .where(and(
      eq(agentActionApprovers.org_id, action.org_id),
      eq(agentActionApprovers.action_id, action.id),
    ))).filter((row) => reviewers.includes(row.user_id));
  if (explicit.length === 0 && reviewers.length > 0) {
    await db.insert(agentActionApprovers).values(reviewers.map((userId) => ({
      org_id: action.org_id,
      action_id: action.id,
      user_id: userId,
    }))).onConflictDoNothing();
  }
  // Recipients are the candidates the review gate accepts: assignees who
  // still pass the room and source checks, or the reviewers when none do.
  return currentActionRecipients(action, reviewers);
}

async function currentActionRecipients(action: AgentAction, candidates: string[]): Promise<string[]> {
  if (candidates.length === 0) return [];
  const accepted = await db.selectDistinct({ user_id: orgMembers.user_id }).from(orgMembers).where(and(
    eq(orgMembers.org_id, action.org_id),
    inArray(orgMembers.user_id, candidates),
    sql`EXISTS (SELECT 1 FROM ${agentActions} WHERE ${agentActions.id} = ${action.id}
      AND ${agentActions.org_id} = ${action.org_id}
      AND ${currentApprovalRecipientSql(sql`${orgMembers.user_id}`)})`,
  ));
  return accepted.map((row) => row.user_id);
}

export async function recordActionApproverDecision(params: {
  orgId: string;
  actionId: string;
  userId: string;
  decision: 'approved' | 'rejected';
}) {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.insert(agentActionApprovers).values({
      org_id: params.orgId,
      action_id: params.actionId,
      user_id: params.userId,
      decision: params.decision,
      decided_at: now,
    }).onConflictDoUpdate({
      target: [agentActionApprovers.action_id, agentActionApprovers.user_id],
      set: {
        decision: params.decision,
        decided_at: now,
        updated_at: now,
      },
    });
    await tx
      .update(agentActionApprovers)
      .set({ decision: 'superseded', decided_at: now, updated_at: now })
      .where(and(
        eq(agentActionApprovers.org_id, params.orgId),
        eq(agentActionApprovers.action_id, params.actionId),
        eq(agentActionApprovers.decision, 'pending'),
        sql`${agentActionApprovers.user_id} <> ${params.userId}`,
      ));
  });
}

export async function syncApprovalToAttention(
  action: AgentAction,
  options?: { deliver?: boolean; reviewers?: string[] },
) {
  if (action.approval_status !== 'pending' || action.approval_tier === 'auto') return [];
  const userIds = await ensureActionApprovers(action, options?.reviewers);
  return raiseApprovalItems(action, userIds, options?.deliver);
}

/** Replaying a saved request, like backfill, must not create an assignment. */
export async function refreshApprovalItems(action: AgentAction, reviewers?: string[]) {
  if (action.approval_status !== 'pending' || action.approval_tier === 'auto') return [];
  const candidates = reviewers ?? (await loadActionReviewers([action])).get(action.id) ?? [];
  return raiseApprovalItems(action, await currentActionRecipients(action, candidates), false);
}

async function raiseApprovalItems(action: AgentAction, userIds: string[], deliver?: boolean) {
  const drafts = userIds.map((userId) => approvalToAttentionDraft(action, userId));
  const raised = await Promise.all(drafts.map((draft) => raisedAttentionItem(draft, db)));
  if (raised.every((item): item is typeof attentionItems.$inferSelect | null => item !== undefined)) return raised;
  // Something to write. The save and a Needs-you read can both have found nothing, so writing takes the action's
  // lock, held until commit, and the upsert looks again under it: the second writer changes nothing (no second
  // event, nothing seen or snoozed opens again). Events and pushes go out after the commit.
  const effects: Array<() => Promise<void>> = [];
  const items = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`approval-attention:${action.org_id}:${action.id}`}, 0))`);
    // Rows are locked in the order removing a member takes them: account, action, attention. Each item and event
    // insert key-shares its owner's account (foreign key), the strongest lock this transaction takes on it, so it is
    // taken here: asked for after the action, it would deadlock with a removal that holds the account.
    await tx.select({ id: users.id }).from(users).where(inArray(users.id, userIds)).orderBy(users.id).for('key share');
    // A decision (approve, reject, expiry) takes the action row first and closes its items after that commits.
    // Holding the row shared until this commit means either the closing sees these items, or this sees the decision.
    const [pending] = await tx.select({ id: agentActions.id }).from(agentActions)
      .where(and(eq(agentActions.id, action.id), eq(agentActions.org_id, action.org_id),
        eq(agentActions.approval_status, 'pending'), ne(agentActions.approval_tier, 'auto')))
      .for('share');
    if (!pending) return [];
    const written: Array<typeof attentionItems.$inferSelect | null> = [];
    for (const [index, draft] of drafts.entries()) {
      const found = raised[index];
      written.push(found !== undefined ? found : await upsertAttentionItem(draft,
        { deliver, executor: tx, afterCommit: (effect) => effects.push(effect) }));
    }
    return written;
  });
  for (const effect of effects) await effect();
  return items;
}

export async function ensureAttentionBackfillForUser(params: { orgId: string; userId: string; role: string }) {
  const legacyNotifications = await db
    .select()
    .from(notifications)
    .where(and(
      eq(notifications.org_id, params.orgId),
      eq(notifications.user_id, params.userId),
      eq(notifications.is_read, false),
    ))
    .orderBy(desc(notifications.created_at))
    .limit(250);
  // The window stays the 250 newest unread rows: filtering before the LIMIT
  // would reach older rows, and projecting one can reopen a finished item with
  // stale text (upsertAttentionItem upserts on dedupe_key). Within the window,
  // rows already projected are found with one lookup and skipped; for them the
  // single-row sync only read their item back.
  const windowRows = legacyNotifications.map((notification) => {
    const { sourceEventId, sourceType, sourceId, dedupeKey } = notificationToAttentionDraft(notification);
    return { notification, sourceEventId, dedupeKey, resolveLink: sourceType === 'task' && sourceId === notification.id && notification.link };
  });
  const alreadyProjected = windowRows.length === 0 ? new Set<string>() : new Set((await db
    .select({ source_event_id: attentionEvents.source_event_id })
    .from(attentionEvents)
    .where(and(
      eq(attentionEvents.org_id, params.orgId),
      eq(attentionEvents.user_id, params.userId),
      eq(attentionEvents.event_type, 'source_event'),
      inArray(attentionEvents.source_event_id, windowRows.map((row) => row.sourceEventId)),
    ))).map((row) => row.source_event_id));
  // The yearly clean-up takes an entry and marks its notices read in one commit (attention-maintenance.ts), maybe since
  // the list above was read: only what is unread now is raised.
  const missing = windowRows.filter((row) => !alreadyProjected.has(row.sourceEventId)).map((row) => row.notification);
  const unread = missing.length === 0 ? new Set<string>() : new Set((await db.select({ id: notifications.id }).from(notifications)
    .where(and(inArray(notifications.id, missing.map((row) => row.id)), eq(notifications.is_read, false)))).map((row) => row.id));
  // Keep the original order and one version per update. A repeated key starts
  // another batch, and a legacy link may resolve to any task in the batch.
  const batch: LegacyNotification[] = [];
  const keys = new Set<string>();
  const flush = async () => {
    if (!batch.length) return;
    await syncNotificationsToAttention(batch, { deliver: false });
    batch.length = 0;
    keys.clear();
  };
  for (const { notification, dedupeKey, resolveLink } of windowRows) {
    if (!unread.has(notification.id)) continue;
    if (resolveLink || keys.has(dedupeKey)) await flush();
    if (resolveLink) {
      await syncNotificationToAttention(notification, { deliver: false });
    } else {
      batch.push(notification);
      keys.add(dedupeKey);
    }
  }
  await flush();

  // 0.3.0-preview.172 noted a mention in a project update as one in a message, which hid its item here.
  const inUpdates = legacyNotifications.filter((row) => row.type === 'mention' && metadataString(objectMetadata(row.metadata), 'project_update_id'));
  if (inUpdates.length) {
    await db.update(attentionItems).set({
      source_type: 'notification', state: 'open_unseen', resolved_at: null, resolution: null,
      version: sql`${attentionItems.version} + 1`, updated_at: new Date(),
    }).where(and(
      eq(attentionItems.org_id, params.orgId), eq(attentionItems.user_id, params.userId), eq(attentionItems.source_type, 'message'),
      inArray(attentionItems.source_id, inUpdates.map((row) => row.id)),
    ));
  }

  // Approval items closed because the user lost access open again once the
  // user reviews the action again; items the user closed stay closed. The
  // review check runs only when the user has such an item for a pending action.
  const closedForAccess = and(
    eq(attentionItems.org_id, params.orgId),
    eq(attentionItems.user_id, params.userId),
    eq(attentionItems.source_type, 'agent_action'),
    eq(attentionItems.state, 'resolved'),
    eq(attentionItems.resolution, 'source_access_removed'),
  );
  const pendingSource = (reviewer: SQL) => sql`EXISTS (SELECT 1 FROM ${agentActions}
    WHERE ${agentActions.id} = ${attentionItems.source_id}
      AND ${agentActions.org_id} = ${attentionItems.org_id} AND ${agentActions.approval_status} = 'pending'
      AND ${reviewer})`;
  const [reopenable] = await db.select({ id: attentionItems.id }).from(attentionItems)
    .where(and(closedForAccess, pendingSource(sql`true`))).limit(1);
  if (reopenable) {
    const reopenedAt = new Date();
    await db.update(attentionItems).set({
      state: 'open_unseen', resolved_at: null, resolution: null,
      version: sql`${attentionItems.version} + 1`, updated_at: reopenedAt,
    }).where(and(closedForAccess, pendingSource(currentApprovalRecipientSql(params.userId))));
  }

  // Actions the user reviews now that have no item for the user yet, so the
  // window moves past approvals already raised. The review check runs only on
  // candidates (see actionReviewerCandidateSql), and not at all when there are none.
  const awaitingApproval = and(
    eq(agentActions.org_id, params.orgId),
    eq(agentActions.approval_status, 'pending'),
    inArray(agentActions.approval_tier, ['quick', 'full']),
  );
  const candidate = (requester?: SQL) => sql`(${actionReviewerCandidateSql(params.userId, params.orgId, requester)}
    AND NOT EXISTS (SELECT 1 FROM ${attentionEvents} raised
      WHERE raised.org_id = ${agentActions.org_id} AND raised.user_id = ${params.userId}
        AND raised.event_type = 'source_event'
        AND raised.source_event_id = 'approval-requested:' || ${agentActions.id}))`;
  const [firstCandidate] = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(awaitingApproval, candidate())).limit(1);
  const pendingActions = !firstCandidate ? [] : await db
    .select()
    .from(agentActions)
    .where(and(
      awaitingApproval,
      // CASE fixes the order: the review check runs after the candidate test.
      withActionRequesterSql((requester) => sql`(CASE WHEN ${candidate(requester.id)}
        THEN ${currentRoleReviewableActionSql(params.userId, undefined, requester)} ELSE false END)`),
    ))
    .orderBy(desc(agentActions.created_at))
    .limit(100);
  const reviewers = await loadActionReviewers(pendingActions);
  for (const action of pendingActions) {
    // A badge or a missing item never grants authority. Only the selected page
    // can assign fallback reviewers, after checking the entire group.
    await refreshApprovalItems(action, reviewers.get(action.id) ?? []);
  }
}

/** How long the badge's reads rest on one back-fill, and how many people's are remembered. */
export const BADGE_BACKFILL_MS = 60_000;
const MAX_BADGE_BACKFILLS = 5_000;
type BadgeBackfill = { role: string; startedAt: number; run: Promise<void>; running: boolean };
const badgeBackfills = new Map<string, BadgeBackfill>();

/**
 * The back-fill for a read of the badge's number alone: at most once a minute
 * for a person in a workspace, at once when their role changed. Reads at the
 * same moment share one run, and a failed run is not remembered. What has its
 * item already counts at once; only an item that still has to be made waits.
 */
export async function ensureAttentionBackfillForBadge(
  params: { orgId: string; userId: string; role: string },
  backfill: typeof ensureAttentionBackfillForUser = ensureAttentionBackfillForUser,
  now: number = performance.now(),
): Promise<void> {
  const key = JSON.stringify([params.orgId, params.userId]);
  const last = badgeBackfills.get(key);
  if (last && last.role === params.role && (last.running || now - last.startedAt < BADGE_BACKFILL_MS)) return last.run;
  const entry: BadgeBackfill = { role: params.role, startedAt: now, run: backfill(params), running: true };
  // The map's first entry is always the oldest run.
  badgeBackfills.delete(key);
  badgeBackfills.set(key, entry);
  if (badgeBackfills.size > MAX_BADGE_BACKFILLS) badgeBackfills.delete(badgeBackfills.keys().next().value!);
  try {
    await entry.run;
  } catch (error) {
    if (badgeBackfills.get(key) === entry) badgeBackfills.delete(key);
    throw error;
  } finally {
    entry.running = false;
  }
}

/** Tests only: the next read of the badge runs the back-fill. */
export function _forgetBadgeBackfillsForTest(): number {
  const size = badgeBackfills.size;
  badgeBackfills.clear();
  return size;
}

/** The return of a postponed item, by a job of its own; the regular pass (attention-maintenance.ts) finds one whose job is missing. */
async function enqueueWake(executor: Pick<typeof db, 'execute'>, item: { id: string; org_id: string; user_id: string }, until: Date) {
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'attention-wake',
    { orgId: item.org_id, userId: item.user_id, itemId: item.id, until: until.toISOString() },
    { executor, delay: until.getTime() - Date.now(), maxAttempts: 5, dedupeKey: `attention-wake:${item.id}:${until.toISOString()}` });
}

export async function transitionAttentionItem(params: {
  orgId: string;
  userId: string;
  itemId: string;
  state: AttentionState;
  resolution?: string | null;
  snoozedUntil?: Date | null;
  actorUserId?: string;
  /** A user acting on their own item: it changes only while they may still open it. */
  viewerId?: string;
  /** Background cleanup must not resolve a newer reply that reused this id. */
  expectedVersion?: number;
  /** Nothing changes while the item shows this event. */
  exceptSourceEventId?: string;
  /** Nothing changes unless the item was postponed to this time or an earlier one. */
  dueBy?: Date;
}) {
  const now = new Date();
  const allowedFrom: Record<AttentionState, AttentionState[]> = {
    open_unseen: ['snoozed'],
    open_seen: ['open_unseen'],
    acknowledged: ['open_unseen', 'open_seen'],
    snoozed: ['open_unseen', 'open_seen', 'acknowledged'],
    resolved: ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'],
    expired: ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'],
    superseded: ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'],
  };
  const marksSeen = ['open_seen', 'acknowledged', 'snoozed', 'resolved', 'expired', 'superseded'].includes(params.state);
  const terminal = ['resolved', 'expired', 'superseded'].includes(params.state);
  const itemWhere = and(
    eq(attentionItems.id, params.itemId),
    eq(attentionItems.org_id, params.orgId),
    eq(attentionItems.user_id, params.userId),
  );
  // A user's change applies only while they may still open the item; the
  // item is locked first so its source type and what it names cannot change
  // before the update reads them (writeAttentionWithSourceTypes).
  const change = (executor: Pick<typeof db, 'update'>, viewerSourceTypes: AttentionSourceScope, lockedIds?: string[]) => executor
    .update(attentionItems)
    .set({
      state: params.state,
      // Back from "Later" (the only way to open_unseen here): as new, at the top of its list.
      seen_at: marksSeen ? sql`COALESCE(${attentionItems.seen_at}, ${now})` : null,
      last_event_at: params.state === 'open_unseen' ? now : undefined,
      acknowledged_at: params.state === 'acknowledged'
        ? sql`COALESCE(${attentionItems.acknowledged_at}, ${now})`
        : undefined,
      snoozed_until: params.state === 'snoozed' ? params.snoozedUntil ?? null : null,
      resolved_at: terminal ? now : null,
      resolution: terminal ? params.resolution ?? null : null,
      // M7 fix round 2 (I3): a document draft's approval item that settles names nothing, whenever it was made.
      body: terminal ? draftItemBodySql() : undefined,
      // What a room entry goes back to once the room is read (room-notices.ts): this choice takes its place.
      // Back from "Later" it is unseen from this version on, so no alert of a message from before leaves now.
      metadata: params.state === 'acknowledged' || params.state === 'snoozed' ? sql`${attentionItems.metadata} - 'room_chosen'`
        : params.state === 'open_unseen' ? sql`CASE WHEN ${attentionItems.metadata} ? 'unseen_from'
          THEN ${attentionItems.metadata} || jsonb_build_object('unseen_from', ${attentionItems.version} + 1) ELSE ${attentionItems.metadata} END` : undefined,
      version: sql`${attentionItems.version} + 1`,
      updated_at: now,
    })
    .where(and(
      itemWhere,
      lockedIds ? lockedAttentionIdsSql(lockedIds) : undefined,
      inArray(attentionItems.state, allowedFrom[params.state]),
      params.viewerId ? visibleAttentionCondition(params.viewerId, viewerSourceTypes) : sql`true`,
      params.expectedVersion === undefined ? undefined : eq(attentionItems.version, params.expectedVersion),
      params.exceptSourceEventId === undefined ? undefined
        : sql`${attentionItems.source_event_id} IS DISTINCT FROM ${params.exceptSourceEventId}`,
      params.dueBy === undefined ? undefined : lte(attentionItems.snoozed_until, params.dueBy),
    ))
    .returning();
  // A closed room entry's notice counts as read, in the same commit: the next message makes it unread again (room-notices.ts).
  // A postponed item's return is queued in the same commit, for the time asked for.
  const settle = async (executor: Pick<typeof db, 'update' | 'execute'>, viewerSourceTypes: AttentionSourceScope, lockedIds?: string[]) => {
    const changed = await change(executor, viewerSourceTypes, lockedIds);
    const noticeId = changed[0] && isRoomEntry(changed[0]) ? changed[0].metadata.legacy_notification_id : null;
    if (terminal && typeof noticeId === 'string') await executor.update(notifications).set({ is_read: true })
      .where(and(eq(notifications.id, noticeId), eq(notifications.org_id, params.orgId), eq(notifications.user_id, params.userId)));
    if (changed[0]?.state === 'snoozed' && params.snoozedUntil) await enqueueWake(executor, changed[0], params.snoozedUntil);
    return changed;
  };
  const [item] = params.viewerId
    ? await writeAttentionWithSourceTypes(itemWhere, (tx, sourceTypes, lockedIds) => settle(tx, sourceTypes, lockedIds), [])
    : terminal || params.state === 'snoozed' ? await db.transaction((tx) => settle(tx, 'all')) : await change(db, 'all');
  if (!item) return null;
  await db.insert(attentionEvents).values({
    org_id: params.orgId,
    attention_item_id: item.id,
    user_id: params.userId,
    event_type: params.state,
    source_event_id: `transition:${item.id}:${item.version}:${params.state}:${now.getTime()}`,
    actor_user_id: params.actorUserId ?? params.userId,
    payload: { resolution: params.resolution ?? null, snoozed_until: params.snoozedUntil?.toISOString() ?? null },
  });
  await emitAttention('attention:updated', item);
  return params.viewerId ? (await loadVisibleAttentionSnapshot(item)) ?? null : item;
}

export async function recordAttentionFeedback(params: {
  orgId: string;
  userId: string;
  itemId: string;
  feedback: 'not_for_me' | 'not_urgent';
}) {
  if (params.feedback === 'not_for_me') {
    return transitionAttentionItem({
      orgId: params.orgId,
      userId: params.userId,
      itemId: params.itemId,
      state: 'resolved',
      resolution: 'not_for_me',
      actorUserId: params.userId,
      viewerId: params.userId,
    });
  }

  const itemWhere = and(
    eq(attentionItems.id, params.itemId),
    eq(attentionItems.org_id, params.orgId),
    eq(attentionItems.user_id, params.userId),
  );
  const now = new Date();
  // Locked first: the item's source type and what it names cannot change
  // between the read and the update (writeAttentionWithSourceTypes).
  const item = await writeAttentionWithSourceTypes(itemWhere, async (tx, sourceTypes, lockedIds) => {
    const [current] = await tx
      .select()
      .from(attentionItems)
      .where(and(
        itemWhere,
        lockedAttentionIdsSql(lockedIds),
        inArray(attentionItems.state, ['open_unseen', 'open_seen', 'acknowledged']),
        visibleAttentionCondition(params.userId, sourceTypes),
      ))
      .limit(1);
    if (!current) return null;
    const metadata = objectMetadata(current.metadata);
    const [updated] = await tx
      .update(attentionItems)
      .set({
        priority: current.priority === 'critical' ? 'high' : 'normal',
        metadata: {
          ...metadata,
          attention_feedback: 'not_urgent',
          attention_feedback_at: now.toISOString(),
        },
        version: sql`${attentionItems.version} + 1`,
        updated_at: now,
      })
      .where(and(eq(attentionItems.id, current.id), visibleAttentionCondition(params.userId, sourceTypes)))
      .returning();
    return updated ?? null;
  }, null);
  if (!item) return null;
  await db.insert(attentionEvents).values({
    org_id: params.orgId,
    attention_item_id: item.id,
    user_id: params.userId,
    event_type: 'feedback',
    source_event_id: `feedback:${item.id}:${item.version}:not_urgent`,
    actor_user_id: params.userId,
    payload: { feedback: 'not_urgent' },
  });
  await emitAttention('attention:updated', item);
  return (await loadVisibleAttentionSnapshot(item)) ?? null;
}

export async function resolveAttentionBySource(params: {
  orgId: string;
  sourceType: string;
  sourceId: string;
  resolution: string;
  actorUserId?: string;
  excludeKind?: string;
  /** The event of the change that closes the rest: an item that shows it by now stays open. */
  exceptSourceEventId?: string;
}) {
  const rows = await db
    .select()
    .from(attentionItems)
    .where(and(
      eq(attentionItems.org_id, params.orgId),
      eq(attentionItems.source_type, params.sourceType),
      eq(attentionItems.source_id, params.sourceId),
      ...(params.excludeKind ? [ne(attentionItems.kind, params.excludeKind)] : []),
      inArray(attentionItems.state, ['open_unseen', 'open_seen', 'acknowledged', 'snoozed']),
    ));
  return Promise.all(rows.map((item) => transitionAttentionItem({
    orgId: item.org_id,
    userId: item.user_id,
    itemId: item.id,
    state: 'resolved',
    resolution: params.resolution,
    actorUserId: params.actorUserId,
    exceptSourceEventId: params.exceptSourceEventId,
  })));
}

/** Bulk sibling of `resolveAttentionBySource` for resolving many sources in one statement. */
export async function resolveAttentionBySources(params: {
  orgId: string;
  sourceType: string;
  sourceIds: readonly string[];
  resolution: string;
  actorUserId?: string;
  excludeKind?: string;
}) {
  if (params.sourceIds.length === 0) return [];
  const openStates: AttentionState[] = ['open_unseen', 'open_seen', 'acknowledged', 'snoozed'];
  const now = new Date();
  const resolved = await db
    .update(attentionItems)
    .set({
      state: 'resolved',
      seen_at: sql`COALESCE(${attentionItems.seen_at}, ${now})`,
      snoozed_until: null,
      resolved_at: now,
      resolution: params.resolution,
      body: draftItemBodySql(),
      version: sql`${attentionItems.version} + 1`,
      updated_at: now,
    })
    .where(and(
      eq(attentionItems.org_id, params.orgId),
      eq(attentionItems.source_type, params.sourceType),
      inArray(attentionItems.source_id, [...params.sourceIds]),
      ...(params.excludeKind ? [ne(attentionItems.kind, params.excludeKind)] : []),
      inArray(attentionItems.state, openStates),
    ))
    .returning();
  if (resolved.length === 0) return [];
  await db.insert(attentionEvents).values(resolved.map((item) => ({
    org_id: item.org_id,
    attention_item_id: item.id,
    user_id: item.user_id,
    event_type: 'resolved',
    source_event_id: `transition:${item.id}:${item.version}:resolved:${now.getTime()}`,
    actor_user_id: params.actorUserId ?? item.user_id,
    payload: { resolution: params.resolution, snoozed_until: null },
  })));
  await Promise.all(resolved.map((item) => emitAttention('attention:updated', item)));
  return resolved;
}
