/**
 * The Inbox visibility rule (`visibleAttentionCondition`) exactly as release
 * 170 had it before its planning-memory change, kept as the reference the
 * current rule must match (attention-visibility-narrowing-db.test.ts).
 *
 * Copied verbatim from apps/api/src/lib/attention.ts and, for the notice
 * rule it reads, nativeNotificationAccessSql from
 * apps/api/src/lib/native-mention-visibility.ts, at d6d09d6a7; only the
 * imports are adjusted. Every helper they call that the change left as it
 * was is imported from the source. Do not edit: it is the oracle.
 */
import { sql, type SQL } from 'drizzle-orm';
import { agentActions, attentionItems, messages, notifications, spaceMembers, spaces, wikiPages } from '@deft/db/schema';
import {
  currentRoleReviewableActionSql, EVERY_REVIEW_GATE_ACTION, type ReviewGateScope,
} from '../../src/lib/agent-action-review-gate.js';
import type { AttentionSourceType } from '../../src/lib/attention.js';
import { visibleDocumentIdSql, visibleDocumentIdViewOrEditSql, visibleDriveIdSql } from '../../src/lib/document-access.js';
import { nativeDeliveryAccessSql, noticeNamesGuestHiddenTaskSql, planOnceSql } from '../../src/lib/native-mention-visibility.js';
import { taskProjectHiddenFromGuestSql } from '../../src/lib/project-visibility.js';
import { readableSpaceSql } from '../../src/lib/space-membership.js';
import { publicSpaceVisibleSql } from '../../src/lib/space-visibility.js';
import { taskAliasColumns, taskHiddenFromGuestSql, visibleTaskSql } from '../../src/lib/task-visibility.js';
import { visibleWikiPageCondition } from '../../src/lib/wiki-visibility.js';

// ---- apps/api/src/lib/attention.ts, lines 86-237 at d6d09d6a7 ----
/** What `readAttentionWithSourceTypes` read: the rows' source types, and the scope of the approval items' actions. */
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

/** The access rule of each source type that has one, for reader `userId`. */
const SOURCE_TYPE_ACCESS: Partial<Record<AttentionSourceType, (userId: string, sourceTypes: AttentionSourceScope) => SQL>> = {
  // A guest sees a task item only while they may see the task (task-visibility.ts);
  // for an owner, admin or member, and for an id naming no task, always true.
  task: (userId) => sql`(NOT ${taskHiddenFromGuestSql(userId, sql`${attentionItems.source_id}`, sql`${attentionItems.org_id}`)}
    AND NOT ${taskProjectHiddenFromGuestSql(userId, sql`${attentionItems.source_id}`, sql`${attentionItems.org_id}`)})`,
  // An agent's request for help on a task (cooperative.ts) names the task in
  // its metadata and carries the agent's text about it: only while the reader
  // may see that task now, owners and admins included (W2-FIX-006). For a
  // guest it is also hidden once the task's project is not connected to what
  // the guest can see (project-visibility.ts).
  agent_channel_event: (userId) => sql`(NOT EXISTS (SELECT 1 FROM tasks assist_task
    WHERE assist_task.id = ${attentionItems.metadata}->>'task_id' AND assist_task.org_id = ${attentionItems.org_id}
      AND NOT ${visibleTaskSql(userId, taskAliasColumns('assist_task'))} OFFSET 0)
    AND NOT ${taskHiddenFromGuestSql(userId, sql`${attentionItems.metadata}->>'task_id'`, sql`${attentionItems.org_id}`)}
    AND NOT ${taskProjectHiddenFromGuestSql(userId, sql`${attentionItems.metadata}->>'task_id'`, sql`${attentionItems.org_id}`)})`,
  native_mention: (userId) => nativeDeliveryAccessSql(userId, sql`${attentionItems.source_id}`, sql`${attentionItems.org_id}`, { planOnce: true }),
  // A document shared with the reader (F9): shown only while they can open it (lib/document-access.ts).
  document: (userId) => visibleDocumentIdSql(userId, sql`${attentionItems.org_id}`, sql`${attentionItems.source_id}`),
  // A request for access to a document (B3), on a reviewer's item: shown only
  // while the request is pending and the reader can edit its document. A
  // lookup by primary key, like the approval gate below, not EXISTS.
  document_access_request: (userId) => sql`COALESCE((
        SELECT ${visibleDocumentIdSql(userId, sql`access_request_item.org_id`, sql`access_request_item.document_id`, 'edit')}
        FROM document_access_requests access_request_item
        WHERE access_request_item.id = ${attentionItems.source_id}
          AND access_request_item.org_id = ${attentionItems.org_id}
          AND access_request_item.status = 'pending'
      ), false)`,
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
  agent_action: (userId, sourceTypes) => sql`COALESCE((
        SELECT ${currentRoleReviewableActionSql(userId, approvalGateScope(sourceTypes))}
        FROM ${agentActions}
        WHERE ${agentActions.id} = ${attentionItems.source_id}
          AND ${agentActions.org_id} = ${attentionItems.org_id}
      ), false)`,
};

/** The source types with an access rule of their own. */
export const ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE: readonly string[] = Object.keys(SOURCE_TYPE_ACCESS);

/**
 * What `readAttentionWithSourceTypes` read on its snapshot: the source types
 * of the rows, and the review gate's scope for the actions of the approval
 * items among them (`ReviewGateScope`), kept apart from the types.
 */
export type AttentionReadScope = Readonly<{ types: readonly string[]; approvals: ReviewGateScope }>;

/**
 * Which rows a visibility condition must cover: `'all'`, the types of the
 * rows it will be evaluated on (`attentionSourceTypesOf`,
 * `writeAttentionWithSourceTypes`: the approval rule is the whole gate), or
 * what `readAttentionWithSourceTypes` read (the approval rule narrowed).
 */
export type AttentionSourceScope = 'all' | readonly string[] | AttentionReadScope;

/**
 * Whether `userId` may see an attention item (the Inbox's visibility rule).
 *
 * PostgreSQL plans every branch of the condition whatever the row, and a
 * backend keeps the memory planning took until its connection closes. Pass
 * the source types the rows can have so only their rules are planned (a
 * message item: a few MB; an approval item, the review gate, more; the whole
 * condition, the sum). A row whose type has a rule that was not
 * asked for is not visible (fail closed), so name every type the statement
 * can meet; on rows of the named types and of types with no rule the result
 * is exactly the `'all'` result. A read's scope (`AttentionReadScope`) narrows
 * the approval rule the same way, by the kinds of the items' actions. A task
 * item, an agent's help request naming a task, and a notice (legacy
 * notification) naming a task in its metadata or link, are hidden from a guest
 * who may not see that task (task-visibility.ts).
 */
export function visibleAttentionCondition(userId: string, sourceTypes: AttentionSourceScope) {
  const ruled = Object.keys(SOURCE_TYPE_ACCESS) as AttentionSourceType[];
  const types = isReadScope(sourceTypes) ? sourceTypes.types : sourceTypes;
  const planned = types === 'all' ? ruled : ruled.filter((type) => types.includes(type));
  // Document and access-request items together take one document check (documentItemsAccessSql).
  const bothDocumentKinds = planned.includes('document') && planned.includes('document_access_request');
  const branches = planned.flatMap((type) => {
    if (bothDocumentKinds && type === 'document_access_request') return [];
    if (bothDocumentKinds && type === 'document') {
      return [sql`OR (${attentionItems.source_type} IN ('document', 'document_access_request') AND ${documentItemsAccessSql(userId)})`];
    }
    return [sql`OR (${attentionItems.source_type} = ${sql.raw(`'${type}'`)} AND ${SOURCE_TYPE_ACCESS[type]!(userId, sourceTypes)})`];
  });
  return sql<boolean>`(
    (${attentionItems.metadata}->>'legacy_notification_id' IS NULL OR
      ${nativeNotificationAccessSql(userId, sql`${attentionItems.metadata}`, sql`${attentionItems.org_id}`, sql`${attentionItems.link}`, sql`${attentionItems.kind}`)})
    AND (
    ${attentionItems.source_type} NOT IN (${sql.join(ruled.map((type) => sql.raw(`'${type}'`)), sql`, `)})
    ${sql.join(branches, sql` `)}
    )
  )`;
}

/**
 * The `document` and `document_access_request` rules of SOURCE_TYPE_ACCESS as
 * one document check, for a row that is one of the two: view on the item's
 * document, or edit on the document of the item's request while that request
 * is pending (a request that is not pending, or not there, names no document,
 * so the check fails). The same results as the two rules; planned as one
 * check (visibleDocumentIdViewOrEditSql) instead of two side by side.
 */
function documentItemsAccessSql(userId: string): SQL {
  const documentId = sql`CASE WHEN ${attentionItems.source_type} = 'document' THEN ${attentionItems.source_id}
    ELSE (SELECT access_request_item.document_id FROM document_access_requests access_request_item
      WHERE access_request_item.id = ${attentionItems.source_id}
        AND access_request_item.org_id = ${attentionItems.org_id}
        AND access_request_item.status = 'pending') END`;
  return visibleDocumentIdViewOrEditSql(userId, sql`${attentionItems.org_id}`, documentId,
    sql`(${attentionItems.source_type} = 'document')`);
}

// ---- apps/api/src/lib/native-mention-visibility.ts, lines 158-226 at d6d09d6a7 ----
/**
 * A notification with a mention delivery follows that delivery's source. Any
 * other notification that names a chat space or message is shown only while
 * the reader can still read it, the same rule the needs-you list applies
 * (lib/attention.ts): the space must be readable, and a named message must
 * exist, not be deleted and sit in a readable space. The space and message
 * are read from `metadata.space_id` / `metadata.message_id`, else from the
 * notification's link (`/chat?space=…&message=…`, or the old `/spaces/…`).
 * Wiki updates follow the current wiki GET/list rule, by stable page id or
 * the exact legacy knowledge link; absent and deleted pages fail closed.
 * A notification that names a task is hidden from a guest who may not see
 * that task (noticeNamesGuestHiddenTaskSql). A notification that names a
 * document (`metadata.document_id`) is shown only while the reader can open
 * that document (visibleDocumentIdSql), whether or not it also names a drive:
 * a document shared with someone outside its drive is theirs to see without
 * the drive. One that names a drive (`metadata.drive_id`) and no document is
 * shown only while the reader can view that drive (visibleDriveIdSql): a
 * drive shared with them, or an admin's change to a private drive's members.
 * A reviewer's notice of a request for access (`document_access_request`,
 * subtype `access_request`; owner review (c)) is shown only while the reader
 * can edit that document and the request (`metadata.access_request_id`, looked
 * up by primary key) is still pending: the rule its attention item follows
 * (lib/attention.ts). The edit check is the same document check, asked once
 * at a role that depends on the row (visibleDocumentIdViewOrEditSql).
 * These checks stand outside the mention/source CASE, so they hold whichever
 * branch the notification takes, a mention delivery included. A notification
 * that names none of these (reminders without a source, system notices) is
 * unaffected.
 */
export function nativeNotificationAccessSql(
  userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL = sql`${notifications.link}`,
  type: SQL = sql`${notifications.type}`,
): SQL {
  const spaceId = sql`coalesce(${metadata}->>'space_id',
    substring(${link} from '^/chat\\?(?:[^#]*&)?space=([^&#]+)'),
    substring(${link} from '^/spaces/([^/?#]+)$'))`;
  const messageId = sql`coalesce(${metadata}->>'message_id',
    substring(${link} from '^/chat\\?(?:[^#]*&)?message=([^&#]+)'))`;
  const driveId = sql`(${metadata}->>'drive_id')`;
  const documentId = sql`(${metadata}->>'document_id')`;
  // A reviewer's notice of a request for access (owner review (c)); never null.
  const accessRequest = sql`COALESCE(${type}::text = 'document_access_request' AND ${metadata}->>'subtype' = 'access_request', false)`;
  const requestPending = sql`COALESCE((SELECT notice_request.status = 'pending' FROM document_access_requests notice_request
      WHERE notice_request.id = ${metadata}->>'access_request_id' AND notice_request.org_id = ${orgId}), false)`;
  // Old wiki notices hold only the route-generated ASCII slug. Accept that
  // exact local link shape; malformed/missing targets fail closed. A stable id
  // takes precedence, so a deleted page can never fall through to a new slug.
  const wikiId = sql`${metadata}->>'wiki_page_id'`;
  const wikiSlug = sql`substring(${link} from '^/knowledge\\?slug=([a-z0-9-]+)$')`;
  const wikiAccess = sql`EXISTS (SELECT 1 FROM ${wikiPages}
    WHERE ${wikiPages.org_id} = ${orgId} AND ${wikiPages.is_deleted} = false
      AND ((${wikiId} IS NOT NULL AND ${wikiPages.id} = ${wikiId})
        OR (${wikiId} IS NULL AND ${wikiPages.slug} = ${wikiSlug}))
      AND ${visibleWikiPageCondition(userId)}
      AND EXISTS (SELECT 1 FROM org_members wiki_member WHERE wiki_member.org_id = ${orgId}
        AND wiki_member.user_id = ${userId} AND wiki_member.is_active = true))`;
  return sql`((${type} IS DISTINCT FROM 'wiki_update' OR ${wikiAccess}) AND (CASE WHEN ${metadata}->>'native_mention_delivery_id' IS NOT NULL
    THEN ${nativeDeliveryAccessSql(userId, sql`${metadata}->>'native_mention_delivery_id'`, orgId, { planOnce: true })}
    ELSE (${spaceId} IS NULL OR ${planOnceSql(readableSpaceSql(userId, spaceId, orgId))})
      AND (${messageId} IS NULL OR EXISTS (
        SELECT 1 FROM messages nlm WHERE nlm.id = ${messageId} AND nlm.org_id = ${orgId}
          AND nlm.is_deleted = false AND ${planOnceSql(readableSpaceSql(userId, sql`nlm.space_id`, orgId))}))
    END)
    AND (CASE WHEN ${documentId} IS NOT NULL THEN (NOT ${accessRequest} OR ${requestPending})
        AND ${visibleDocumentIdViewOrEditSql(userId, orgId, documentId, sql`NOT ${accessRequest}`)}
      WHEN ${driveId} IS NOT NULL THEN ${visibleDriveIdSql(userId, orgId, driveId)}
      ELSE true END)
    AND NOT ${noticeNamesGuestHiddenTaskSql(userId, metadata, orgId, link)})`;
}
