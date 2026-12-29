import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { notifications, users, wikiPages } from '@deft/db/schema';
import { visibleWikiPageCondition, wikiPageNotRoutedSql, wikiPageTextFromOwnRoomsSql } from './wiki-visibility.js';
import { planOnceEnd, type PlanOnce } from './plan-once.js';
import { publicSpaceVisibleSql } from './space-visibility.js';
import { readableSpaceSql } from './space-membership.js';
import { guestTaskScopeSql, memberProjectOrNamedTaskSql, restrictedTaskRuleSql, taskAliasColumns, taskHiddenFromGuestSql } from './task-visibility.js';
import { signOffNoticeVisibleSql } from './task-sign-off-sql.js';
import { guestVisibleProjectSql, projectAliasColumns } from './project-visibility.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import { visibleDocumentIdSql, visibleDocumentIdViewOrEditSql, visibleDriveIdSql } from './document-access.js';
import type { NativeMentionSource } from '@deft/shared';

// Watchers are subscriptions, not sufficient authority for new mention
// surfaces on a restricted task.
function nativeRestrictedTaskAccessSql(userId: string | SQL, options?: PlanOnce): SQL {
  return sql`(coalesce(t.metadata->>'visibility', 'org') <> 'restricted'
    OR t.created_by = ${userId} OR t.assignee_id = ${userId} OR p.lead_id = ${userId}
    OR coalesce(t.metadata->'visible_user_ids', '[]'::jsonb) ? ${userId}
    OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ${userId}${planOnceEnd(options)}))`;
}

// The restricted rule above, and a guest sees only the tasks of their
// projects and the tasks that name them (task-visibility.ts). For a query
// naming the task `t` and its project `p`.
export function nativeTaskAccessSql(userId: string | SQL): SQL {
  return sql`COALESCE((${nativeRestrictedTaskAccessSql(userId)} AND ${guestTaskScopeSql(userId, taskAliasColumns('t'))}), false)`;
}

// A wiki page source follows visibleWikiPageCondition (wiki-visibility.ts),
// written out here for the page `w` in one lookup: that rule's own form costs
// the Inbox's attention rule about 2 MB more to plan. The reader is already an
// active member of the workspace (checked once, below). A page routed into the
// workspace (email and app captures) is read only by its owner (a memory page)
// or by its space's members while the space is not archived; any other page
// by everyone (org), its writer (a memory page, or a space page with no space)
// or its space's members. wiki-space-page-access-db holds both helpers to the
// same answers.
const WIKI_NOT_ROUTED = sql`(${wikiPageNotRoutedSql(sql`w.created_via`)})`;

// A task or task comment source follows the restricted rule in its branch,
// and the guest rule (nativeTaskAccessSql) once for both kinds at the end.
// A document source (drives S3) follows the document access check
// (visibleDocumentIdSql, F3). Every source kind is listed in `branches`, so a
// new kind can't be added without deciding its rule: `document_comment` has
// none (null) and is never visible, since comment mentions are told by
// lib/document-comments.ts and never recorded as sources.
//
// `documents: false` leaves the document branch out (a document source is
// then never visible): for the mention-delivery rule, which every Inbox and
// notification read plans. A document mention is delivered as a
// `document_mention` notification that names the document (its own branch in
// nativeNotificationAccessSql), never as a delivery-linked row, so that rule
// never needs it.
//
// `planOnce` ends each branch's EXISTS in OFFSET 0 (see planOnceSql), for the
// mention-delivery rule inside the Inbox and notification rules and for the
// mentioned pages of a text (resolveNativeMentions): it changes no
// result, only how many times PostgreSQL plans the branches.
export function nativeSourceAccessSql(
  userId: string | SQL, kind: SQL, sourceId: SQL, orgId: SQL, options: { documents?: boolean; planOnce?: boolean } = {},
): SQL {
  const once = planOnceEnd(options);
  const branches: Record<NativeMentionSource['kind'], SQL | null> = {
    message: sql`EXISTS (
        SELECT 1 FROM messages m JOIN spaces s ON s.id = m.space_id AND s.org_id = m.org_id
        WHERE m.id = ${sourceId} AND m.org_id = ${orgId} AND m.is_deleted = false
        AND ((s.is_archived = false AND ${publicSpaceVisibleSql(sql`s.type`, sql`s.org_id`, userId, options)})
          OR EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = s.id AND sm.user_id = ${userId}${once}))${once})`,
    task: sql`EXISTS (
        SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE t.id = ${sourceId} AND t.org_id = ${orgId} AND t.is_deleted = false AND p.is_deleted = false
        AND ${nativeRestrictedTaskAccessSql(userId, options)}${once})`,
    task_comment: sql`EXISTS (
        SELECT 1 FROM task_comments tc JOIN tasks t ON t.id = tc.task_id AND t.org_id = tc.org_id
        JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE tc.id = ${sourceId} AND tc.org_id = ${orgId} AND tc.is_deleted = false
        AND t.is_deleted = false AND p.is_deleted = false AND ${nativeRestrictedTaskAccessSql(userId, options)}${once})`,
    wiki_page: sql`EXISTS (
        SELECT 1 FROM wiki_pages w WHERE w.id = ${sourceId} AND w.org_id = ${orgId} AND w.is_deleted = false
        AND ((w.scope = 'org' AND ${WIKI_NOT_ROUTED} AND (${fullWorkspaceViewSql(userId, sql`w.org_id`)} OR (EXISTS (
            SELECT 1 FROM space_members gsm JOIN spaces gs ON gs.id = gsm.space_id
            WHERE gsm.user_id = ${userId} AND gs.org_id = w.org_id AND (gs.id = w.space_id OR gs.id = w.origin_space_id)
              AND EXISTS (SELECT 1 FROM org_members gom WHERE gom.org_id = w.org_id
                AND gom.user_id = ${userId} AND gom.is_active = true))
            AND ${wikiPageTextFromOwnRoomsSql(userId, { org_id: sql`w.org_id`, id: sql`w.id`, origin_space_id: sql`w.origin_space_id`, origin_message_id: sql`w.origin_message_id` })})))
          OR (w.user_id = ${userId} AND (w.scope = 'user' OR (w.scope = 'space' AND w.space_id IS NULL AND ${WIKI_NOT_ROUTED})))
          OR (w.scope = 'space' AND EXISTS (
            SELECT 1 FROM space_members sm JOIN spaces ws ON ws.id = sm.space_id
            WHERE sm.space_id = w.space_id AND sm.user_id = ${userId}
              AND (${WIKI_NOT_ROUTED} OR (ws.is_archived = false AND ws.org_id = w.org_id)))))${once})`,
    document: options.documents === false ? null : visibleDocumentIdSql(userId, orgId, sourceId),
    document_comment: null,
  };
  // A comment follows its task's rule: planned once, the two kinds take one copy of it, on the task either names.
  const taskOfEither = sql`(${kind} IN ('task', 'task_comment') AND EXISTS (
        SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE t.id = (CASE WHEN ${kind} = 'task' THEN ${sourceId} ELSE (SELECT tc.task_id FROM task_comments tc
            WHERE tc.id = ${sourceId} AND tc.org_id = ${orgId} AND tc.is_deleted = false) END)
          AND t.org_id = ${orgId} AND t.is_deleted = false AND p.is_deleted = false
          AND ${nativeRestrictedTaskAccessSql(userId, options)}${once}))`;
  // The names are the keys above, written as literals as before; a kind with no rule matches nothing.
  const ruled = Object.entries(branches).flatMap(([name, rule]) => {
    if (options.planOnce && name === 'task_comment') return [];
    if (options.planOnce && name === 'task') return [taskOfEither];
    return rule ? [sql`(${kind} = ${sql.raw(`'${name}'`)} AND ${rule})`] : [];
  });
  return sql`(
    EXISTS (SELECT 1 FROM org_members nm WHERE nm.org_id = ${orgId}
      AND nm.user_id = ${userId} AND nm.is_active = true)
    AND (${sql.join(ruled, sql`
      OR `)})
    AND NOT (${kind} IN ('task', 'task_comment') AND ${taskHiddenFromGuestSql(
      userId,
      sql`CASE WHEN ${kind} = 'task' THEN ${sourceId} ELSE (SELECT guest_comment.task_id FROM task_comments guest_comment
        WHERE guest_comment.id = ${sourceId} AND guest_comment.org_id = ${orgId}) END`,
      orgId,
    )})
  )`;
}

/**
 * True when the mention delivery `deliveryId` of `orgId` is to `userId`, its
 * source still mentions them (its current references name them: a tag taken
 * out takes the notice with it, in every state, and one put back brings it
 * back; 168 M1), no newer delivered notice to them for the same source has
 * replaced it (a tag taken out and put back in separate publications tells
 * them again, by design; they then see the new notice only), and its source
 * is one they may see (nativeSourceAccessSql).
 * The references are refreshed by each publication: a chat message's edit
 * queues one, and a save of a task description, a wiki page or a document
 * refreshes them with it, so a tag taken out leaves the Inbox at once. Task
 * comments are not edited.
 *
 * `planOnce`, for the Inbox and notification rules, where the check sits in
 * an OR or a CASE and is never joined: the EXISTS and its source branches end
 * in OFFSET 0 (planOnceSql). Without it PostgreSQL plans the check twice, and
 * each source branch inside each copy twice again. The result is the same.
 * A plain filter of a statement takes it too (listNativeMentionAttention,
 * chat-mention-seen.ts): the check then runs once per mention found and is
 * never joined to them, whatever the table statistics say.
 */
export function nativeDeliveryAccessSql(
  userId: string | SQL, deliveryId: SQL, orgId: SQL, options: { planOnce?: boolean } = {},
): SQL {
  const planOnce = options.planOnce === true;
  return sql`EXISTS (
    SELECT 1 FROM native_mention_deliveries nd
    JOIN native_reference_states nr ON nr.id = nd.source_state_id AND nr.org_id = nd.org_id
    WHERE nd.id = ${deliveryId} AND nd.org_id = ${orgId}
      AND nd.recipient_user_id = ${userId} AND nr.is_deleted = false
      AND nr.current_refs @> jsonb_build_array(jsonb_build_object('resource_type', 'person', 'resource_id', nd.recipient_user_id::text))
      AND NOT EXISTS (SELECT 1 FROM native_mention_deliveries newer
        WHERE newer.org_id = nd.org_id AND newer.source_state_id = nd.source_state_id
          AND newer.recipient_user_id = nd.recipient_user_id AND newer.publication_revision > nd.publication_revision
          AND newer.status = 'delivered')
      AND ${nativeSourceAccessSql(userId, sql`nr.source_kind`, sql`nr.source_id`, sql`nr.org_id`, { documents: false, planOnce })}${planOnce ? sql`
    OFFSET 0` : sql``}
  )`;
}

/**
 * `condition`, planned once. PostgreSQL plans a correlated EXISTS that sits
 * in an expression (an OR, a CASE) twice: as a subplan run per row, and as a
 * hashed alternative over the whole table, and keeps both plans' memory
 * until the connection closes (document-attachment-access.ts). Wrapped in a
 * subquery with no FROM that ends in OFFSET 0, nothing in `condition` refers
 * to that subquery, so no hashed alternative can be built for it.
 *
 * The same result for a condition that is never null (an EXISTS); a null
 * condition reads as false.
 */
export function planOnceSql(condition: SQL): SQL {
  return sql`EXISTS (SELECT 1 WHERE ${condition} OFFSET 0)`;
}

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
 * A notice about a sign-off of a task (`metadata.sign_off_id`) is shown only
 * while the reader may see that task (signOffNoticeVisibleSql), in every role.
 * A notice of a plain "@Name" in a task or a comment on one is shown only
 * while the reader may see that task (taskMentionVisibleSql), in every role.
 * A notice that names records of an app (`metadata.named_app_id`) is shown only
 * while the reader may open that app (leadersAndAppSql).
 * These checks stand outside the mention/source CASE, so they hold whichever
 * branch the notification takes, a mention delivery included. A notification
 * that names none of these (reminders without a source, system notices) is
 * unaffected.
 */
export function nativeNotificationAccessSql(
  userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL = sql`${notifications.link}`,
  type: SQL = sql`${notifications.type}`, shape: NoticeShape = EVERY_NOTICE,
): SQL {
  return noticeAccessSql(userId, metadata, orgId, link, type, { delivery: false, document: false }, shape).condition;
}

/**
 * What the notices a statement can meet name, so that it plans only the checks they need (PostgreSQL plans every
 * branch of the rule whatever the row). A rule given a shape answers exactly as the whole rule on a notice that
 * names nothing outside the shape, and false on any other (fail closed). Read the shape first, on the snapshot the
 * rule runs on or on rows locked until it has run: `noticeShapeColumns`, `noticeShapeOf`.
 */
export type NoticeShape = Readonly<Record<'wiki' | 'delivery' | 'space' | 'message' | 'document' | 'drive' | 'work' | 'taskMention' | 'signOff' | 'leaders' | 'app', boolean>>;

/** Any notice: the whole rule. */
export const EVERY_NOTICE: NoticeShape = Object.freeze({
  wiki: true, delivery: true, space: true, message: true, document: true, drive: true, work: true, taskMention: true, signOff: true, leaders: true, app: true,
});

/**
 * What a notice names, from its own columns: each test is never null. `work`: a task or a project (noticeNamesGuestHiddenTaskSql).
 * `leaders`: the team pulse, a strain alert and the weekly team digest, which are written for who leads the workspace.
 * `space` and `message` only without a mention delivery, `drive` only without a document: the rule (noticeAccessSql) asks
 * for a place only in the ELSE of its delivery check and for a drive only after its document check, so a notice naming
 * both is answered without them, and is outside every shape that lacks the delivery or the document.
 */
export function noticeShapeColumns(metadata: SQL, link: SQL, type: SQL): Record<keyof NoticeShape, SQL<boolean>> {
  const named = noticeReferences(metadata, link);
  return {
    wiki: sql<boolean>`(${type} IS NOT DISTINCT FROM 'wiki_update')`,
    delivery: sql<boolean>`(${named.deliveryId} IS NOT NULL)`,
    space: sql<boolean>`(${named.deliveryId} IS NULL AND ${named.spaceId} IS NOT NULL)`,
    message: sql<boolean>`(${named.deliveryId} IS NULL AND ${named.messageId} IS NOT NULL)`,
    document: sql<boolean>`(${named.documentId} IS NOT NULL)`,
    drive: sql<boolean>`(${named.documentId} IS NULL AND ${named.driveId} IS NOT NULL)`,
    work: sql<boolean>`(COALESCE(${link} LIKE '/tasks?%', false) OR COALESCE((
      SELECT bool_or(right(noticed_key, 7) = 'task_id' OR right(noticed_key, 10) = 'project_id'
        OR noticed_key IN ('taskId', 'task_ids', 'blocking_deps', 'projectId'))
      FROM jsonb_object_keys(${noticeObjectSql(metadata)}) noticed_key), false))`,
    taskMention: taskMentionSql(metadata, type),
    signOff: sql<boolean>`(${named.signOffId} IS NOT NULL)`,
    leaders: noticeForLeadersSql(metadata),
    app: sql<boolean>`(${named.appId} IS NOT NULL)`,
  };
}

/** Whether a notice is of a plain "@Name" in a task or a comment on one (routes/tasks.ts). Never null. */
export function taskMentionSql(metadata: SQL, type: SQL): SQL<boolean> {
  return sql<boolean>`COALESCE(${type} = 'mention' AND ${metadata}->>'task_id' IS NOT NULL, false)`;
}

/**
 * Such a notice is shown while its task is there and `userId`, an active member, may see it (visibleTaskSql), as when
 * it was made. That rule is the restricted one, asked here, and a guest's, which every notice naming a task is asked
 * (noticeNamesGuestHiddenTaskSql); together they are planned once. Never null.
 */
export function taskMentionVisibleSql(userId: string | SQL, metadata: SQL, orgId: SQL): SQL {
  return sql`COALESCE((SELECT ${restrictedTaskRuleSql(userId, taskAliasColumns('mention_task'))}
      AND (SELECT NOT mention_project.is_deleted FROM projects mention_project WHERE mention_project.id = mention_task.project_id)
      AND (SELECT mention_reader.is_active FROM org_members mention_reader WHERE mention_reader.org_id = ${orgId} AND mention_reader.user_id = ${userId})
    FROM tasks mention_task
    WHERE mention_task.id = ${metadata}->>'task_id' AND mention_task.org_id = ${orgId} AND mention_task.is_deleted = false), false)`;
}

/** Whether a notice is a team pulse, a strain alert or a weekly team digest. Never null. */
export function noticeForLeadersSql(metadata: SQL): SQL<boolean> {
  return sql<boolean>`(COALESCE(${metadata}->>'type' IN ('manager_pulse', 'burnout_alert'), false) OR ${metadata}->'digest_full' IS NOT NULL)`;
}

/** Those are written for the owners and the admins, and shown to a reader only while they are one. */
export function leadsWorkspaceSql(userId: string | SQL, orgId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM org_members notice_leader WHERE notice_leader.org_id = ${orgId}
    AND notice_leader.user_id = ${userId} AND notice_leader.is_active = true AND notice_leader.role IN ('owner', 'admin'))`;
}

/**
 * The two checks of a notice that ask who the reader is in the workspace now, in one lookup, since PostgreSQL plans this
 * for every notice:
 * - one written for who leads the workspace (noticeForLeadersSql), as leadsWorkspaceSql has it;
 * - one that names records of an app (lib/app-date-reminders.ts): shown while that app is on and the reader is in the
 *   workspace and not a guest, as its records are (module-access-policy.ts).
 * True for a notice that is neither. Never null.
 */
export function leadersAndAppSql(userId: string | SQL, metadata: SQL, orgId: SQL): SQL {
  const leaders = noticeForLeadersSql(metadata), appId = sql`(${metadata}->>'named_app_id')`;
  return sql`((NOT ${leaders} AND ${appId} IS NULL) OR COALESCE((
    SELECT notice_reader.is_active AND (NOT ${leaders} OR notice_reader.role IN ('owner', 'admin'))
      AND (${appId} IS NULL OR (notice_reader.role <> 'guest' AND (
        SELECT named_app.is_enabled AND NOT named_app.is_deleted FROM module_installations named_app
        WHERE named_app.id = ${appId} AND named_app.org_id = ${orgId})))
    FROM org_members notice_reader WHERE notice_reader.org_id = ${orgId} AND notice_reader.user_id = ${userId}), false))`;
}

/** The shape covering every one of `rows`, read with `noticeShapeColumns`. */
export function noticeShapeOf(rows: ReadonlyArray<Record<keyof NoticeShape, unknown>>): NoticeShape {
  const names = (part: keyof NoticeShape) => rows.some((row) => row[part] !== false);
  return Object.freeze({
    wiki: names('wiki'), delivery: names('delivery'), space: names('space'), message: names('message'),
    document: names('document'), drive: names('drive'), work: names('work'), taskMention: names('taskMention'), signOff: names('signOff'), leaders: names('leaders'), app: names('app'),
  });
}

/** `noticeShapeColumns` of the notifications table. */
export const notificationShapeColumns = noticeShapeColumns(
  sql`${notifications.metadata}`, sql`${notifications.link}`, sql`${notifications.type}`,
);

/** The place, mention delivery, document, drive and sign-off a notice names; each null when it names none. */
function noticeReferences(metadata: SQL, link: SQL) {
  return {
    spaceId: sql`coalesce(${metadata}->>'space_id',
    substring(${link} from '^/chat\\?(?:[^#]*&)?space=([^&#]+)'),
    substring(${link} from '^/spaces/([^/?#]+)$'))`,
    messageId: sql`coalesce(${metadata}->>'message_id',
    substring(${link} from '^/chat\\?(?:[^#]*&)?message=([^&#]+)'))`,
    driveId: sql`(${metadata}->>'drive_id')`,
    documentId: sql`(${metadata}->>'document_id')`,
    deliveryId: sql`${metadata}->>'native_mention_delivery_id'`,
    signOffId: sql`(${metadata}->>'sign_off_id')`,
    appId: sql`(${metadata}->>'named_app_id')`,
  };
}

function noticeObjectSql(metadata: SQL): SQL {
  return sql`CASE WHEN jsonb_typeof(${metadata}) = 'object' THEN ${metadata} ELSE '{}'::jsonb END`;
}

/**
 * The checks of a notice that nativeNotificationAccessSqlLeaving leaves to
 * its caller: the mention delivery it names (null when it names none), and
 * the document it names with whether view suffices there (null when it
 * names none; never null where a document is named).
 */
export type NoticeLeftChecks = Readonly<{ deliveryId: SQL; documentId: SQL; documentViewSuffices: SQL }>;

/**
 * nativeNotificationAccessSql with its mention delivery check
 * (`leave.delivery`) or its document check (`leave.document`) taken as
 * passed, for a caller that makes that check itself, once for this notice
 * and its other uses of the same check (the Inbox rule, lib/attention.ts).
 * The result is exactly the whole rule when the caller ANDs, for the checks
 * it left out:
 * - `deliveryId IS NULL OR nativeDeliveryAccessSql(userId, deliveryId, orgId)`;
 * - `documentId IS NULL OR visibleDocumentIdViewOrEditSql(userId, orgId, documentId, documentViewSuffices)`.
 * Each check sits in a CASE of the whole rule whose other branches it does
 * not touch, and is never null, so the rule is the rest AND those.
 */
export function nativeNotificationAccessSqlLeaving(
  userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL, type: SQL, leave: Readonly<{ delivery: boolean; document: boolean }>,
  shape: NoticeShape = EVERY_NOTICE,
): { condition: SQL; left: NoticeLeftChecks } {
  return noticeAccessSql(userId, metadata, orgId, link, type, leave, shape);
}

function noticeAccessSql(
  userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL, type: SQL, leave: Readonly<{ delivery: boolean; document: boolean }>,
  shape: NoticeShape,
): { condition: SQL; left: NoticeLeftChecks } {
  const { spaceId, messageId, driveId, documentId, deliveryId, signOffId } = noticeReferences(metadata, link);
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
  const documentViewSuffices = sql`NOT ${accessRequest}`;
  const deliveryCheck = leave.delivery ? sql`true` : nativeDeliveryAccessSql(userId, deliveryId, orgId, { planOnce: true });
  const documentCheck = leave.document ? sql`` : sql`
        AND ${visibleDocumentIdViewOrEditSql(userId, orgId, documentId, documentViewSuffices)}`;
  // Each check is left out when the shape says no row needs it. `outside` then hides a row that names it after all.
  const placeChecks = [
    ...(shape.space ? [sql`(${spaceId} IS NULL OR ${planOnceSql(readableSpaceSql(userId, spaceId, orgId))})`] : []),
    ...(shape.message ? [sql`(${messageId} IS NULL OR EXISTS (
        SELECT 1 FROM messages nlm WHERE nlm.id = ${messageId} AND nlm.org_id = ${orgId}
          AND nlm.is_deleted = false AND ${planOnceSql(readableSpaceSql(userId, sql`nlm.space_id`, orgId))}))`] : []),
  ];
  const place = placeChecks.length ? sql.join(placeChecks, sql`
      AND `) : sql`true`;
  const documentWhens = [
    ...(shape.document ? [sql`WHEN ${documentId} IS NOT NULL THEN (NOT ${accessRequest} OR ${requestPending})${documentCheck}`] : []),
    ...(shape.drive ? [sql`WHEN ${driveId} IS NOT NULL THEN ${visibleDriveIdSql(userId, orgId, driveId)}`] : []),
  ];
  const names = noticeShapeColumns(metadata, link, type);
  const outside = (Object.keys(names) as Array<keyof NoticeShape>).filter((part) => !shape[part]).map((part) => names[part]);
  const placeAndDelivery = shape.delivery ? sql`(CASE WHEN ${deliveryId} IS NOT NULL
    THEN ${deliveryCheck}
    ELSE ${place}
    END)` : sql`(${place})`;
  const named = sql`(${outside.length ? sql`NOT (${sql.join(outside, sql` OR `)}) AND ` : sql``}${
    shape.wiki ? sql`(${type} IS DISTINCT FROM 'wiki_update' OR ${wikiAccess}) AND ` : sql``}${placeAndDelivery}${
    documentWhens.length ? sql`
    AND (CASE ${sql.join(documentWhens, sql`
      `)}
      ELSE true END)` : sql``}${
    shape.work ? sql`
    AND NOT ${noticeNamesGuestHiddenTaskSql(userId, metadata, orgId, link)}` : sql``})`;
  const withSignOff = !shape.signOff ? named
    : sql`(${named} AND (${signOffId} IS NULL OR ${signOffNoticeVisibleSql(userId, signOffId, orgId)}))`;
  const withTaskMention = !shape.taskMention ? withSignOff
    : sql`(${withSignOff} AND (NOT ${names.taskMention} OR ${taskMentionVisibleSql(userId, metadata, orgId)}))`;
  // `outside` hides a notice that names records of an app when the shape has none.
  const condition = shape.app ? sql`(${withTaskMention} AND ${leadersAndAppSql(userId, metadata, orgId)})`
    : !shape.leaders ? withTaskMention
      : sql`(${withTaskMention} AND (NOT ${names.leaders} OR ${leadsWorkspaceSql(userId, orgId)}))`;
  return {
    condition,
    left: {
      deliveryId: leave.delivery ? sql`(${deliveryId})` : sql`NULL::text`,
      documentId: leave.document ? documentId : sql`NULL::text`,
      documentViewSuffices,
    },
  };
}

/**
 * True when a notice (a notification or an attention item) names a task that
 * `userId`, as a guest of `orgId`, may not see (task-visibility.ts). A task
 * is named by a metadata key ending in `task_id` (or `taskId`), by the
 * `task_ids` or `blocking_deps` arrays, or by a `/tasks?task=` link holding a key (`PREFIX-N`,
 * any prefix) or a task id. Also true when it names a project the guest may
 * not see (project-visibility.ts): the project of a named task, a metadata
 * key ending in `project_id`, or a `/tasks?project=` link; or a mention in an
 * update of a project whose updates they may not read. Always false for
 * an owner, admin or member.
 *
 * One lookup (a scalar subquery), no IN or EXISTS: PostgreSQL plans this on
 * every Inbox read (lib/attention.ts), and plans an IN or EXISTS twice.
 */
export function noticeNamesGuestHiddenTaskSql(userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL): SQL {
  const object = noticeObjectSql(metadata);
  const taskIds = sql`CASE WHEN jsonb_typeof(${metadata}->'task_ids') = 'array' THEN ${metadata}->'task_ids' ELSE '[]'::jsonb END
    || CASE WHEN jsonb_typeof(${metadata}->'blocking_deps') = 'array' THEN ${metadata}->'blocking_deps' ELSE '[]'::jsonb END`;
  // The link's task reference, URL-decoded only for the separators a key or id may hold.
  const ref = sql`replace(substring(${link} from '^/tasks\\?(?:[^#]*&)?task=([^&#]+)'), '%2D', '-')`;
  const refNumber = sql`substring(${ref} from '-([0-9]{1,9})$')`;
  const refPrefix = sql`left(${ref}, length(${ref}) - length(${refNumber}) - 1)`;
  return sql`(NOT ${fullWorkspaceViewSql(userId, orgId)} AND COALESCE((
    SELECT true FROM (
        SELECT noticed_task.project_id, true AS of_task, noticed_task.hidden AS task_hidden
        FROM (
            SELECT named.value AS task_id FROM jsonb_each_text(${object}) named
              WHERE right(named.key, 7) = 'task_id' OR named.key = 'taskId'
            UNION ALL SELECT listed.value FROM jsonb_array_elements_text(${taskIds}) listed
            UNION ALL SELECT ${ref}
            -- OFFSET 0: the link is taken apart once for the notice, not again for every project of the workspace.
            UNION ALL SELECT ref_task.id FROM (SELECT upper(${refPrefix}) AS prefix, ${refNumber}::int AS number OFFSET 0) link_key
              JOIN projects ref_project ON ref_project.org_id = ${orgId} AND upper(ref_project.prefix) = link_key.prefix
              JOIN tasks ref_task ON ref_task.project_id = ref_project.id AND ref_task.org_id = ${orgId}
                AND ref_task.number = link_key.number
              WHERE link_key.number IS NOT NULL
          ) noticed
          -- Each task by its key (OFFSET 0): a join let the planner hash every
          -- task of the workspace once per notice.
          CROSS JOIN LATERAL (SELECT named_task.project_id,
              ${memberProjectOrNamedTaskSql(userId, taskAliasColumns('named_task'))} IS NOT TRUE AS hidden
            FROM tasks named_task WHERE named_task.id = noticed.task_id AND named_task.org_id = ${orgId} OFFSET 0) noticed_task
        -- A notice may also name a project directly: a metadata key ending in
        -- project_id (or projectId), or a /tasks?project= link.
        UNION ALL SELECT named_project.value, false, false FROM jsonb_each_text(${object}) named_project
          WHERE right(named_project.key, 10) = 'project_id' OR named_project.key = 'projectId'
        UNION ALL SELECT substring(${link} from '^/tasks\\?(?:[^#]*&)?project=([^&#]+)'), false, false
        OFFSET 0
      ) noticed_ref
    WHERE noticed_ref.task_hidden
      -- The project of a named task (the notice also names its key) and a
      -- project named directly, through one copy of the project rule: hidden
      -- once the project is not connected to what the guest can see, for
      -- example after their only task in it was deleted (project-visibility.ts).
      -- A mention in an update of the project is read as the updates are
      -- (readsProjectUpdatesSql): there a task of the project does not count.
      -- A lookup by the project's key, not a join: a join let the planner
      -- test every project of the workspace (and scan its tasks) per notice.
      -- A project named directly counts only in this workspace.
      OR COALESCE((SELECT ${guestVisibleProjectSql(userId, projectAliasColumns('noticed_project'),
        sql`noticed_ref.of_task OR ${metadata}->>'project_update_id' IS NULL`)} IS NOT TRUE
        FROM projects noticed_project WHERE noticed_project.id = noticed_ref.project_id
          AND (noticed_ref.of_task OR noticed_project.org_id = ${orgId})), false)
    LIMIT 1), false))`;
}

/** True when a notification about to be created may name a task or a project (cheap pre-check before `noticeNamesGuestHiddenTaskSql`). */
export function noticeMayNameTask(metadata: unknown, link: string | null | undefined): boolean {
  if (typeof link === 'string' && link.startsWith('/tasks?')) return true;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  return Object.keys(metadata).some((key) => key.endsWith('task_id') || key === 'taskId' || key === 'task_ids' || key === 'blocking_deps'
    || key.endsWith('project_id') || key === 'projectId');
}

/**
 * True when a notification about to be created for `userId` in `orgId` names
 * a task that they, as a guest, may not see: such a notification is not
 * created, so neither its row nor its live event reaches them. `executor`:
 * the caller's transaction, when it creates the notification in one.
 */
export async function noticeHidesTaskFrom(
  values: { user_id: string; org_id: string; metadata?: unknown; link?: string | null },
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  if (!noticeMayNameTask(values.metadata, values.link)) return false;
  const metadata = values.metadata && typeof values.metadata === 'object' ? JSON.stringify(values.metadata) : '{}';
  // Read as a value on the recipient's user row: a recipient that does not
  // exist gets no notification anyway (notification-policy.ts).
  const [row] = await executor.select({
    hidden: sql<boolean>`${noticeNamesGuestHiddenTaskSql(
      values.user_id, sql`${metadata}::jsonb`, sql`${values.org_id}::text`, sql`${values.link ?? null}::text`,
    )}`,
  }).from(users).where(eq(users.id, values.user_id)).limit(1);
  return row?.hidden === true;
}

/**
 * The notification ids among `ids` the user may still read, checked again
 * right before a list responds: a source deleted or a room left while the
 * route did its other queries drops the row instead of sending its body.
 */
export async function currentlyVisibleNotificationIds(user: { id: string; org_id: string }, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: notifications.id }).from(notifications).where(and(
    inArray(notifications.id, ids),
    eq(notifications.user_id, user.id),
    eq(notifications.org_id, user.org_id),
    nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
  ));
  return new Set(rows.map((row) => row.id));
}
