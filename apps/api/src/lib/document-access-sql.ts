// Who may open a document or a drive, and with what role: the one access
// check (spec 5.2, consult rule C7). Every read of a document, drive, folder
// or drive file, on every surface (REST, live editing, Defty, MCP, search,
// mentions, the inbox, export), goes through these functions. Don't write a
// copy.
//
// A person's role on a document is the highest of:
// - their drive role: a drive_members row naming them, or naming a chat
//   (space) of the drive's workspace they are a member of. An archived chat
//   keeps granting its members, as messages do (lib/attention.ts);
// - on an open drive: full for a human owner or admin of the workspace, the
//   drive's default role for a human member. Worked out here, never stored;
// - a share of the document, naming them or a chat they are in;
// - a chat's folder (doc_folder_links): the role a chat they are in holds on
//   a folder of the document's drive that the document is under, at any
//   depth (in it, in a folder under it, or a sub-page of a document there).
//   Never full, and nothing on the rest of the drive: it gives no drive role
//   (visibleDriveCondition never reads it). Like a chat's drive membership,
//   the chat must be in the drive's workspace and an archived chat keeps
//   granting. Deleting the folder deletes its link in the same transaction
//   (lib/documents.ts deleteFolder), so a link always names a live folder.
// A personal drive's owner holds a `full` drive_members row (F4's
// ensurePersonalDrive); there is no rule of its own for it.
//
// Nothing is granted:
// - for a deleted document, or a document in a deleted drive;
// - for a spreadsheet while spreadsheets are switched off
//   (DEFT_SHEETS_ENABLED, lib/sheets-enabled.ts): nobody can open one, its
//   owner included, so every reader, notice and event that asks this rule
//   agrees with the switch. With the switch on, the rule has no such
//   condition at all. Only visibleDocumentCondition, documentIdVisibleSql and
//   documentViewersQuery carry it, and there is no parameter to turn it off;
// - by a frozen drive's own grants (its members, its default role, owners and
//   admins, and its chat folders). A share out of a frozen drive gives view
//   at most;
// - to anyone who is not an active member of the document's workspace, nor,
//   for an agent user, whose own agent employee (users.agent_employee_id) in
//   that workspace is paused or deleted, nor to a user of any other kind
//   (system);
// - to a guest or an agent user through an open drive: they get only what
//   names them or their chats.
// Roles are read from org_members for the document's workspace, never from a
// session or token claim.
//
// Agents, specifically:
// - Defty's own user never passes: it has no users.agent_employee_id, and its
//   internal employee row is deleted (ensureDeftyEmployee). Defty's tools
//   check access as the person asking;
// - a clone made before M8 shares its source's user (routes/agent-employees.ts,
//   clone), so its access follows the source employee, the one
//   users.agent_employee_id names; MCP's document tools refuse an employee
//   whose user another employee row names (lib/mcp-tools/documents.ts). A
//   clone made since gets its own user.
//
// The conditions are OR'd EXISTS branches, never a computed maximum:
// PostgreSQL plans every branch of a condition whatever the row, and the
// backend keeps that memory. An oversized condition ran a 512 MB database out
// of memory in releases 145 to 149. document-access-planning-db.test.ts holds
// every form to a budget. Besides drives and documents they read only:
// - drive_members, document_shares and doc_folder_links (the grants), and
//   doc_folders, for where a document sits (folderAncestorsSql);
// - space_members (who is in a chat);
// - spaces, because space_members has no org_id and a chat can move to
//   another workspace after a grant was written (the principal triggers
//   check only when a grant is written), so a chat counts only while it is in
//   the document's workspace;
// - org_members (active, role), users (kind, agent_employee_id) and
//   agent_employees (active, not deleted).
// The role lookups ask the same conditions at each role from full down, in
// one CASE, so each EXISTS stops at its first match and one row comes back.
//
// The conditions read no database themselves, so the workspace export can
// use them on its own snapshot. This module imports no database module
// either (the export may never load lib/db.ts, workspace-export-db.test.ts):
// document-access.ts re-exports everything here and adds the lookups that
// run on the app's database (documentRoleFor, driveRoleFor,
// spaceMembersWhoCannotOpen, canHoldDocumentAccess, documentViewers). Import
// from there unless the code must not load the app's database client.
import { sql, type SQL } from 'drizzle-orm';
import { DOC_ROLES, documents, drives, type DocRole } from '@deft/db/documents';
import { driveFiles } from '@deft/db/drive-files';
import { planOnceEnd, type PlanOnce } from './plan-once.js';
import { andSpreadsheetsHiddenSql } from './sheets-enabled.js';

export type { DocRole };

/** A workspace id, or a column of the statement (the attention rule, export). */
export type OrgRef = string | SQL;

type UserRef = string | SQL;

export const DOC_ROLE_RANK: Record<DocRole, 1 | 2 | 3 | 4> = { view: 1, comment: 2, edit: 3, full: 4 };

/** True when `role` is `min` or higher. No role is never enough. */
export function roleAtLeast(role: DocRole | null, min: DocRole): boolean {
  return role !== null && DOC_ROLE_RANK[role] >= DOC_ROLE_RANK[min];
}

function checkedRole(min: DocRole): DocRole {
  if (!Object.hasOwn(DOC_ROLE_RANK, min)) throw new Error(`unknown document role: ${String(min)}`);
  return min;
}

/**
 * One row with the highest role at which `visibleAt` holds, or a null role:
 * the condition asked at full, edit, comment and view in turn. CASE stops at
 * the first that holds, and each EXISTS at its first matching grant.
 */
export function highestRoleSql(visibleAt: (min: DocRole) => SQL): SQL {
  return sql`SELECT CASE ${sql.join(DOC_ROLES.map((role) => sql`WHEN ${visibleAt(role)} THEN ${sql.raw(`'${role}'`)}`), sql` `)} END AS role`;
}

/** The columns of the drive a grant is correlated with. */
type DriveRefs = { id: SQL; org: SQL; kind: SQL; defaultRole: SQL; frozenAt: SQL };

const drivesTable: DriveRefs = {
  id: sql`${drives.id}`, org: sql`${drives.org_id}`, kind: sql`${drives.kind}`,
  defaultRole: sql`${drives.default_role}`, frozenAt: sql`${drives.frozen_at}`,
};

/**
 * The drive as the inner alias `access_drive`. Every table the check reads is
 * aliased `access_*`, so its own references to the outer `documents` or
 * `drives` table (the list conditions) are never captured. Expressions a
 * caller passes in can't be protected that way, since the caller may use the
 * same alias names: visibleDocumentIdSql binds them before any `access_*`
 * alias is in scope (`access_target`, documentIdVisibleSql). The list
 * conditions and role lookups take only values, sent as parameters.
 */
const accessDrive: DriveRefs = {
  id: sql.raw('access_drive.id'), org: sql.raw('access_drive.org_id'), kind: sql.raw('access_drive.kind'),
  defaultRole: sql.raw('access_drive.default_role'), frozenAt: sql.raw('access_drive.frozen_at'),
};

/**
 * One way to hold a role: the rows that grant it (`from` and `where`,
 * correlated with the drive or the document) and the role they grant.
 * `highest` is the most it can grant, so a branch that can never reach the
 * asked role is left out of the statement. With no `from`, `where` reads rows
 * the statement already has.
 */
type Grant = { from: SQL | null; where: SQL; role: SQL; highest: DocRole };

/** Grants that all need `guard` (a frozen drive's own grants need it unfrozen). */
type GrantGroup = { guard: SQL | null; grants: Grant[] };

/**
 * The rows of a grant table that name a chat of the drive's workspace the
 * person is in. For one document or drive (`byId`) the chat and the seat are
 * lookups by key, as in folderGrantOn, which PostgreSQL plans in less memory
 * than the join; over many documents the join stays.
 */
function chatGrant(
  table: 'drive_members' | 'document_shares', alias: string, of: SQL, userId: UserRef, orgId: SQL, byId: boolean,
): Pick<Grant, 'from' | 'where'> {
  const chat = sql.raw(`${alias}.principal_id`);
  const rows = sql.raw(`${table} ${alias}`);
  const named = sql`${of} AND ${sql.raw(alias)}.principal_type = 'space'`;
  if (!byId) return {
    from: sql`${rows}
          JOIN spaces access_chat ON access_chat.id = ${chat}
          JOIN space_members access_chat_seat ON access_chat_seat.space_id = access_chat.id`,
    where: sql`${named}
          AND access_chat.org_id = ${orgId} AND access_chat_seat.user_id = ${userId}`,
  };
  return {
    from: rows,
    where: sql`${named}
          AND (SELECT access_chat.org_id FROM spaces access_chat WHERE access_chat.id = ${chat}) = ${orgId}
          AND (SELECT true FROM space_members access_chat_seat
            WHERE access_chat_seat.space_id = ${chat} AND access_chat_seat.user_id = ${userId} LIMIT 1)`,
  };
}

/** The columns of the actor's own membership row and user (activeActorSql), of the drive's workspace. */
type ActorRefs = { role: SQL; kind: SQL };
const accessActor: ActorRefs = { role: sql.raw('access_actor.role'), kind: sql.raw('access_actor_user.kind') };

/**
 * The drive's own grants: its members (people and chats), and on an open drive owners, admins and members.
 * `actor`: the row that says the person is active in the workspace, when the grants are asked inside that lookup;
 * it is the same row the open drive's rule reads (org_members holds one per person and workspace).
 */
function driveGrants(userId: UserRef, drive: DriveRefs, actor?: ActorRefs): GrantGroup {
  return {
    guard: sql`${drive.frozenAt} IS NULL`,
    grants: [
      {
        from: sql`drive_members access_member`,
        where: sql`access_member.drive_id = ${drive.id} AND access_member.principal_type = 'user'
          AND access_member.principal_id = ${userId}`,
        role: sql`access_member.role`,
        highest: 'full',
      },
      {
        ...chatGrant('drive_members', 'access_chat_member', sql`access_chat_member.drive_id = ${drive.id}`, userId, drive.org, actor !== undefined),
        role: sql`access_chat_member.role`,
        highest: 'full',
      },
      actor ? {
        from: null,
        where: sql`${drive.kind} = 'open' AND ${actor.role} IN ('owner', 'admin', 'member') AND ${actor.kind} = 'human'`,
        role: sql`CASE WHEN ${actor.role} IN ('owner', 'admin') THEN 'full' ELSE ${drive.defaultRole} END`,
        highest: 'full',
      } : {
        from: sql`org_members access_open JOIN users access_open_user ON access_open_user.id = access_open.user_id`,
        where: sql`${drive.kind} = 'open' AND access_open.org_id = ${drive.org} AND access_open.user_id = ${userId}
          AND access_open.is_active = true AND access_open.role IN ('owner', 'admin', 'member')
          AND access_open_user.kind = 'human'`,
        role: sql`CASE WHEN access_open.role IN ('owner', 'admin') THEN 'full' ELSE ${drive.defaultRole} END`,
        highest: 'full',
      },
    ],
  };
}

/** The document's shares, to the person or a chat they are in. Out of a frozen drive they give view at most. */
function shareGrants(userId: UserRef, documentId: SQL, drive: DriveRefs, byId: boolean): GrantGroup {
  const capped = (role: SQL) => sql`CASE WHEN ${drive.frozenAt} IS NULL THEN ${role} ELSE 'view' END`;
  return {
    guard: null,
    grants: [
      {
        from: sql`document_shares access_share`,
        where: sql`access_share.document_id = ${documentId} AND access_share.principal_type = 'user'
          AND access_share.principal_id = ${userId}`,
        role: capped(sql`access_share.role`),
        highest: 'edit',
      },
      {
        ...chatGrant('document_shares', 'access_chat_share', sql`access_chat_share.document_id = ${documentId}`, userId, drive.org, byId),
        role: capped(sql`access_chat_share.role`),
        highest: 'edit',
      },
    ],
  };
}

/**
 * Everything a document or a folder sits in, at every depth, as one column
 * of ids: the start itself, a document's parent pages, and the folders above
 * them. Start from a document (`documentId`) or a folder (`folderId`). It
 * climbs one step a row: from a document to its parent page or the folder it
 * is in (never both), from a folder to its parent folder. Each step reads one
 * row by its primary key, so a document costs as many index reads as it is
 * deep. Document and folder ids never meet (each table makes its own), so a
 * caller compares the column with folder ids. UNION (not UNION ALL) drops a
 * row already seen, so a cycle (which moves refuse) still ends. A page is in
 * its parent's drive and a folder's parent in its drive (upgrade 155's keys),
 * so the walk never leaves the drive.
 *
 * Its shape is the one that costs the planner least (one column, one lookup
 * per table, each a one-row subquery, not a join): the Inbox's rule plans
 * the document check (once, for document items and for notices naming a
 * document), and attention-visibility-narrowing-db.test.ts holds that
 * rule's budget. A walk up from the document rather than down from the
 * linked folders: it is the same few reads whatever the folder holds. The
 * folder grant reads it as an array (folderGrantOn), not as a table.
 */
function folderAncestorsSql(start: { documentId: SQL } | { folderId: SQL }): SQL {
  const node = 'documentId' in start ? start.documentId : start.folderId;
  return sql`(WITH RECURSIVE access_up(node_id) AS (
      SELECT (${node})::text
      UNION
      SELECT COALESCE(
          (SELECT COALESCE(access_up_doc.parent_document_id, access_up_doc.folder_id) FROM documents access_up_doc WHERE access_up_doc.id = access_up.node_id),
          (SELECT access_up_folder.parent_folder_id FROM doc_folders access_up_folder WHERE access_up_folder.id = access_up.node_id))
      FROM access_up
      WHERE access_up.node_id IS NOT NULL
    )
    SELECT access_up.node_id FROM access_up WHERE access_up.node_id IS NOT NULL)`;
}

/**
 * A chat's folder (doc_folder_links), as a grant on what sits under it: a
 * link of the drive to a folder that `ancestors` holds, naming a chat of the
 * drive's workspace that `userId` is in (`chat`: only that chat). The folder
 * is not read: a link names a live folder of its drive (the key, and
 * deleteFolder removes the link). A frozen drive gives nothing through it
 * (the group's guard), as through its own members. Never full. The chat's
 * workspace and the person's seat are one-row lookups, not joins, for the
 * planner's sake (folderAncestorsSql).
 *
 * The links are matched against the walk as an array (`folder_id =
 * ANY(ARRAY(walk))`): the same links as joining the walk (it is one column
 * of ids, never null), read through the (drive_id, folder_id) index. As an
 * array the walk is a subplan of its own, not a relation of the EXISTS, so
 * PostgreSQL plans no joins over it: in the Inbox's whole rule that took the
 * peak planning memory from 74.2 MB to 66.6 MB, and private memory from
 * 49.4 MB to 48.2 MB (measured locally; see the report of piece 20).
 */
function folderGrantOn(userId: UserRef, drive: DriveRefs, ancestors: SQL, chat?: SQL): Grant {
  return {
    from: sql`doc_folder_links access_folder_link`,
    where: sql`access_folder_link.drive_id = ${drive.id} AND access_folder_link.folder_id = ANY(ARRAY${ancestors})
      AND access_folder_link.principal_type = 'space'${
        chat === undefined ? sql`` : sql` AND access_folder_link.principal_id = ${chat}`}
      AND (SELECT access_folder_chat.org_id FROM spaces access_folder_chat WHERE access_folder_chat.id = access_folder_link.principal_id) = ${drive.org}
      AND (SELECT true FROM space_members access_folder_seat
        WHERE access_folder_seat.space_id = access_folder_link.principal_id AND access_folder_seat.user_id = ${userId} LIMIT 1)`,
    role: sql`access_folder_link.role`,
    highest: 'edit',
  };
}

function driveHasFolderLinkSql(drive: DriveRefs): SQL {
  return sql`EXISTS (SELECT 1 FROM doc_folder_links access_has_link WHERE access_has_link.drive_id = ${drive.id} AND access_has_link.principal_type = 'space')`;
}

/** The document's chat folders: the folders it is under, linked to a chat the person is in. Nothing out of a frozen drive. */
function folderGrants(userId: UserRef, documentId: SQL, drive: DriveRefs): GrantGroup {
  return {
    guard: sql`${drive.frozenAt} IS NULL AND ${driveHasFolderLinkSql(drive)}`,
    grants: [folderGrantOn(userId, drive, folderAncestorsSql({ documentId }))],
  };
}

/**
 * The chat folders a drive file sits under: the folders above `folderId` (the
 * file's folder, null at the drive's root) linked to a chat the person is in.
 * The same grant as a document's (folderGrantOn). Nothing out of a frozen drive.
 */
function folderFileGrants(userId: UserRef, folderId: SQL, drive: DriveRefs): GrantGroup {
  return {
    guard: sql`${drive.frozenAt} IS NULL AND ${driveHasFolderLinkSql(drive)}`,
    grants: [folderGrantOn(userId, drive, folderAncestorsSql({ folderId }))],
  };
}

/** The roles at least `min`, as an SQL list of literals (they come from DOC_ROLES). */
function rolesAtLeastList(min: DocRole): SQL {
  return sql.raw(DOC_ROLES.filter((role) => roleAtLeast(role, min)).map((r) => `'${r}'`).join(', '));
}

/**
 * The groups as one boolean: OR'd EXISTS branches, each filtered to roles at
 * least `min`, or by `filter` instead (the view-or-edit check, which passes
 * view so that every branch is kept).
 */
function anyGrant(groups: GrantGroup[], min: DocRole, filter?: (role: SQL) => SQL, once = sql``): SQL {
  // Every role is at least view, so view needs no filter.
  const roleFilter = filter ?? ((role: SQL) => (min === 'view' ? sql`` : sql` AND ${role} IN (${rolesAtLeastList(min)})`));
  const parts: SQL[] = [];
  for (const group of groups) {
    const branches = group.grants.filter((grant) => roleAtLeast(grant.highest, min))
      .map((grant) => grant.from
        ? sql`EXISTS (SELECT 1 FROM ${grant.from} WHERE ${grant.where}${roleFilter(grant.role)}${once})`
        : sql`(${grant.where}${roleFilter(grant.role)})`);
    if (branches.length === 0) continue;
    const any = sql.join(branches, sql` OR `);
    parts.push(group.guard ? sql`(${group.guard} AND (${any}))` : sql`(${any})`);
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
}

/**
 * True when `userId` may act in the workspace `orgId` at all: an active
 * member there, and, unless human, an agent user whose own employee (the one
 * `users.agent_employee_id` names, as provisioning records it) belongs to
 * that workspace and user and is active and not deleted. Another employee
 * row naming the same user counts for nothing, and so does a user of any
 * other kind. Every branch needs it. Only when checking the grants behind
 * a proposal for a human reader can the named employee be inactive.
 *
 * `userId` and `orgId` are parameters, `access_target` columns or another
 * alias that isn't `access_*`: never caller SQL (see accessDrive).
 */
function activeActorSql(userId: UserRef, orgId: OrgRef, reviewedEmployeeId?: SQL, once = sql``, holds?: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM org_members access_actor
    JOIN users access_actor_user ON access_actor_user.id = access_actor.user_id
    WHERE access_actor.org_id = ${orgId} AND access_actor.user_id = ${userId} AND access_actor.is_active = true
      AND (access_actor_user.kind = 'human' OR (access_actor_user.kind = 'agent'
        AND EXISTS (SELECT 1 FROM agent_employees access_actor_employee
          WHERE access_actor_employee.id = access_actor_user.agent_employee_id
            AND access_actor_employee.org_id = access_actor.org_id AND access_actor_employee.user_id = access_actor.user_id
            AND ${reviewedEmployeeId
              ? sql`(access_actor_employee.id = ${reviewedEmployeeId} OR
                     (access_actor_employee.is_active = true AND access_actor_employee.is_deleted = false))`
              : sql`access_actor_employee.is_active = true AND access_actor_employee.is_deleted = false`}${once})))${holds ? sql`
      AND ${holds}` : sql``}${once})`;
}

/**
 * The access rule for the document row `documentId` in the drive row `access_drive`, given the actor check is made.
 * With `actor` (the actor check's own row), for one document: the same grants in the form that plans in the least memory.
 */
function documentGrants(userId: UserRef, documentId: SQL, actor?: ActorRefs): GrantGroup[] {
  return [driveGrants(userId, accessDrive, actor), shareGrants(userId, documentId, accessDrive, actor !== undefined), folderGrants(userId, documentId, accessDrive)];
}

/**
 * visibleDocumentIdSql, with the person as a value or a column
 * (spaceMembersWhoCannotOpen). The caller's expressions are bound first, in
 * `access_target`: a derived table with no FROM, written before any `access_*`
 * alias exists, so nothing of this check is in scope there and they resolve
 * in the caller's query whatever aliases it uses. Everything after reads them
 * through `access_target`.
 *
 * With `viewSuffices` (a caller's boolean expression, bound in
 * `access_target` like the others) the role asked depends on the caller's
 * row: view where it is true, edit where it isn't, in one copy of the
 * grants (visibleDocumentIdViewOrEditSql).
 */
function documentIdVisibleSql(
  userId: UserRef, orgId: OrgRef, documentId: SQL, min: DocRole, viewSuffices?: SQL, reviewedEmployeeId?: SQL,
  options?: PlanOnce,
): SQL {
  const once = planOnceEnd(options);
  const user = sql.raw('access_target.user_id');
  const floor = viewSuffices === undefined ? undefined
    : (role: SQL) => sql` AND (access_target.view_suffices OR ${role} IN (${rolesAtLeastList('edit')}))`;
  return sql`EXISTS (SELECT 1
    FROM (SELECT (${documentId})::text AS id, (${orgId})::text AS org_id, (${userId})::text AS user_id${
      viewSuffices === undefined ? sql`` : sql`, (${viewSuffices})::boolean AS view_suffices`}) access_target
    JOIN documents access_doc ON access_doc.id = access_target.id AND access_doc.org_id = access_target.org_id
    JOIN drives access_drive ON access_drive.id = access_doc.drive_id AND access_drive.org_id = access_doc.org_id
    WHERE access_doc.is_deleted = false AND access_drive.is_deleted = false${andSpreadsheetsHiddenSql(sql.raw('access_doc.kind'))}
      AND ${options?.planOnce
        ? activeActorSql(user, sql.raw('access_target.org_id'), reviewedEmployeeId, once,
          anyGrant(documentGrants(user, sql.raw('access_doc.id'), accessActor), checkedRole(min), floor, once))
        : sql`${activeActorSql(user, sql.raw('access_target.org_id'), reviewedEmployeeId)}
      AND ${anyGrant(documentGrants(user, sql.raw('access_doc.id')), checkedRole(min), floor)}`}${once})`;
}

/**
 * For a query over the `documents` table (not aliased): true for a document
 * of `orgId` that `userId` can open with at least `min` (view by default).
 */
export function visibleDocumentCondition(userId: string, orgId: string, min: DocRole = 'view'): SQL {
  return sql`(${documents.org_id} = ${orgId} AND ${documents.is_deleted} = false${andSpreadsheetsHiddenSql(sql`${documents.kind}`)}
    AND ${activeActorSql(userId, orgId)}
    AND EXISTS (SELECT 1 FROM drives access_drive
      WHERE access_drive.id = ${documents.drive_id} AND access_drive.org_id = ${documents.org_id}
        AND access_drive.is_deleted = false
        AND ${anyGrant(documentGrants(userId, sql`${documents.id}`), checkedRole(min))}))`;
}

/**
 * The same rule for any statement: true when the document `documentId` of
 * `orgId` exists and `userId` can open it with at least `min`. Any of the
 * three may be columns of the statement (an attention item's `org_id` and
 * `source_id`, an exported row's document id, a notification's recipient
 * and `metadata->>'document_id'`), under any alias, the check's own
 * `access_*` names included: they are bound before those exist
 * (documentIdVisibleSql).
 *
 * `planOnce`, for a statement that asks about one document (who asked for an
 * approval, what it came from): the same grants in the form that plans in the
 * least memory. Leave it off where the statement asks about many documents:
 * there PostgreSQL reads the grants once for all of them.
 */
export function visibleDocumentIdSql(userId: string | SQL, orgId: OrgRef, documentId: SQL, min: DocRole = 'view', options?: PlanOnce): SQL {
  return documentIdVisibleSql(userId, orgId, documentId, min, undefined, undefined, options);
}

/**
 * For human review of an existing proposal only. Check both viewers' current
 * grants, allowing the proposing employee alone to be paused or removed.
 * This never authorizes opening a document as that employee.
 */
export function visibleDocumentProposalSourceSql(viewer: SQL, orgId: SQL, documentId: SQL, employeeId: SQL): SQL {
  return documentIdVisibleSql(viewer, orgId, documentId, 'view', undefined, employeeId, { planOnce: true });
}

/**
 * visibleDocumentIdSql at a role that depends on the caller's row: at least
 * view where `viewSuffices` is true, at least edit where it is false (a
 * document's image: view while it is in the content, edit for history;
 * lib/document-attachment-access.ts). It is the same check, asked once:
 * each grant is held to `viewSuffices OR` its role is at least edit, so it
 * plans as one check rather than as a view and an edit check side by side.
 * `viewSuffices` may be a column of the statement under any alias, like the
 * others; it must not be null.
 */
export function visibleDocumentIdViewOrEditSql(userId: string | SQL, orgId: OrgRef, documentId: SQL, viewSuffices: SQL): SQL {
  return documentIdVisibleSql(userId, orgId, documentId, 'view', viewSuffices);
}

/**
 * The statement documentRoleFor runs: one row, the highest role at which
 * visibleDocumentCondition holds for the document. Exported for its planning
 * test.
 */
export function documentRoleQuery(userId: string, orgId: string, documentId: string): SQL {
  return highestRoleSql((min) => sql`EXISTS (SELECT 1 FROM ${documents}
    WHERE ${documents.id} = ${documentId} AND ${visibleDocumentCondition(userId, orgId, min)})`);
}

/**
 * The drive rule by id, with the person as a value or a column. The caller's
 * expressions are bound first, in `access_target`, as in documentIdVisibleSql.
 */
function driveIdVisibleSql(userId: UserRef, orgId: OrgRef, driveId: SQL, min: DocRole): SQL {
  const user = sql.raw('access_target.user_id');
  return sql`EXISTS (SELECT 1
    FROM (SELECT (${driveId})::text AS id, (${orgId})::text AS org_id, (${userId})::text AS user_id) access_target
    JOIN drives access_drive ON access_drive.id = access_target.id AND access_drive.org_id = access_target.org_id
    WHERE access_drive.is_deleted = false
      AND ${activeActorSql(user, sql.raw('access_target.org_id'))}
      AND ${anyGrant([driveGrants(user, accessDrive)], checkedRole(min))})`;
}

/**
 * For any statement: true when the drive `driveId` of `orgId` exists and
 * `userId` holds at least `min` on it (view by default), exactly as
 * visibleDriveCondition. Any of the three may be a column of the statement
 * under any alias (a notification's recipient, workspace and
 * `metadata->>'drive_id'`): they are bound before the check's own aliases.
 */
export function visibleDriveIdSql(userId: string | SQL, orgId: OrgRef, driveId: SQL, min: DocRole = 'view'): SQL {
  return driveIdVisibleSql(userId, orgId, driveId, min);
}

/**
 * For a query over the `drives` table (not aliased): true for a drive of
 * `orgId` where `userId` holds at least `min` (view by default). A share of
 * a document gives no role on its drive.
 */
export function visibleDriveCondition(userId: string, orgId: string, min: DocRole = 'view'): SQL {
  return sql`(${drives.org_id} = ${orgId} AND ${drives.is_deleted} = false
    AND ${activeActorSql(userId, orgId)}
    AND ${anyGrant([driveGrants(userId, drivesTable)], checkedRole(min))})`;
}

/**
 * The statement driveRoleFor runs: one row, the highest role at which
 * visibleDriveCondition holds for the drive. Exported for its planning test.
 */
export function driveRoleQuery(userId: string, orgId: string, driveId: string): SQL {
  return highestRoleSql((min) => sql`EXISTS (SELECT 1 FROM ${drives}
    WHERE ${drives.id} = ${driveId} AND ${visibleDriveCondition(userId, orgId, min)})`);
}

/**
 * The statement folderLinkRoleFor runs: one row, the highest role `userId`
 * holds on the live folder `folderId` of `orgId` through a chat's folder
 * (the folder itself or one above it linked to a chat they are in), or a
 * null role. The same grant the document rule reads (folderGrantOn), asked of
 * a folder: what a document made in it would give them through the link.
 * It is not a drive role and adds nothing to one. Exported for its planning
 * test.
 */
export function folderLinkRoleQuery(userId: string, orgId: string, folderId: string): SQL {
  return highestRoleSql((min) => folderIdLinkVisibleSql(userId, orgId, sql`${folderId}`, min));
}

/**
 * True when `userId` holds at least `min` on the live folder `folderId` of
 * `orgId` through a chat's folder (folderLinkRoleQuery's condition). Any of
 * the three may be a column of the statement; they are bound first, in
 * `access_target`, as in documentIdVisibleSql.
 */
export function folderIdLinkVisibleSql(userId: UserRef, orgId: OrgRef, folderId: SQL, min: DocRole = 'view'): SQL {
  const user = sql.raw('access_target.user_id');
  return sql`EXISTS (SELECT 1
    FROM (SELECT (${folderId})::text AS id, (${orgId})::text AS org_id, (${userId})::text AS user_id) access_target
    JOIN doc_folders access_target_folder ON access_target_folder.id = access_target.id AND access_target_folder.org_id = access_target.org_id
    JOIN drives access_drive ON access_drive.id = access_target_folder.drive_id AND access_drive.org_id = access_target_folder.org_id
    WHERE access_target_folder.is_deleted = false AND access_drive.is_deleted = false
      AND ${activeActorSql(user, sql.raw('access_target.org_id'))}
      AND ${anyGrant([{ guard: sql`access_drive.frozen_at IS NULL`, grants: [folderGrantOn(user, accessDrive,
        folderAncestorsSql({ folderId: sql.raw('access_target_folder.id') }))] }], checkedRole(min))})`;
}

/**
 * The rule for a file in a drive (lib/drive-files.ts): its drive's role, or
 * a chat folder it sits under (the folder rule, as for a document), for a
 * live file in a live drive. With the person as a value or a column; the
 * caller's expressions are bound first, in `access_target`, as in
 * documentIdVisibleSql.
 */
export function visibleDriveFileIdSql(userId: string | SQL, orgId: OrgRef, driveFileId: SQL, min: DocRole = 'view'): SQL {
  const user = sql.raw('access_target.user_id');
  return sql`EXISTS (SELECT 1
    FROM (SELECT (${driveFileId})::text AS id, (${orgId})::text AS org_id, (${userId})::text AS user_id) access_target
    JOIN drive_files access_file ON access_file.id = access_target.id AND access_file.org_id = access_target.org_id
    JOIN drives access_drive ON access_drive.id = access_file.drive_id AND access_drive.org_id = access_file.org_id
    WHERE access_file.is_deleted = false AND access_drive.is_deleted = false
      AND ${activeActorSql(user, sql.raw('access_target.org_id'))}
      AND ${anyGrant([driveGrants(user, accessDrive), folderFileGrants(user, sql.raw('access_file.folder_id'), accessDrive)], checkedRole(min))})`;
}

/**
 * The same rule for a query over the `drive_files` table (not aliased): true
 * for a live file of `orgId` that `userId` can open, through its drive's role
 * or a chat folder it sits under. The grants are visibleDriveFileIdSql's,
 * asked once for each drive and folder of the workspace rather than once for
 * each file, for a search over many files. Only folders of a drive that has a
 * folder linked to one of the person's chats are asked about.
 */
export function visibleDriveFileCondition(userId: string, orgId: string): SQL {
  return sql`(${driveFiles.org_id} = ${orgId} AND ${driveFiles.is_deleted} = false AND (
    ${driveFiles.drive_id} IN (SELECT ${drives.id} FROM ${drives} WHERE ${visibleDriveCondition(userId, orgId)})
    OR ${driveFiles.folder_id} IN (SELECT access_folder.id FROM doc_folders access_folder
      JOIN drives access_drive ON access_drive.id = access_folder.drive_id AND access_drive.org_id = access_folder.org_id
      WHERE access_folder.org_id = ${orgId} AND access_drive.is_deleted = false
        AND access_folder.drive_id IN (SELECT access_near_link.drive_id FROM doc_folder_links access_near_link
          JOIN space_members access_near_seat ON access_near_seat.space_id = access_near_link.principal_id
          WHERE access_near_link.org_id = ${orgId} AND access_near_link.principal_type = 'space' AND access_near_seat.user_id = ${userId})
        AND ${activeActorSql(userId, orgId)}
        AND ${anyGrant([folderFileGrants(userId, sql.raw('access_folder.id'), accessDrive)], 'view')})))`;
}

/**
 * The statement driveFileRoleFor runs: one row, the highest role `userId`
 * holds on the live drive file `driveFileId` (visibleDriveFileIdSql), or a
 * null role. Exported for its planning test.
 */
export function driveFileRoleQuery(userId: string, orgId: string, driveFileId: string): SQL {
  return highestRoleSql((min) => visibleDriveFileIdSql(userId, orgId, sql`${driveFileId}`, min));
}

/**
 * True when `userId` holds the folder grant of the chat `spaceId` on its
 * linked folder `folderId` (the folder rule, folderGrantOn, held through that
 * chat alone): an active actor of `orgId` (activeActorSql: an active member,
 * an agent whose employee is active), with a seat in that chat, on a live
 * folder of a live, unfrozen drive. Every value may be a column of the
 * statement; they are bound first, in `access_target`. The Docs tab names
 * the folder and lists what is in it only while this holds.
 */
export function chatFolderHeldSql(userId: UserRef, orgId: OrgRef, spaceId: SQL, folderId: SQL): SQL {
  const user = sql.raw('access_target.user_id');
  return sql`EXISTS (SELECT 1
    FROM (SELECT (${folderId})::text AS folder_id, (${orgId})::text AS org_id, (${userId})::text AS user_id,
      (${spaceId})::text AS space_id) access_target
    JOIN doc_folders access_target_folder ON access_target_folder.id = access_target.folder_id
      AND access_target_folder.org_id = access_target.org_id
    JOIN drives access_drive ON access_drive.id = access_target_folder.drive_id AND access_drive.org_id = access_target_folder.org_id
    WHERE access_target_folder.is_deleted = false AND access_drive.is_deleted = false
      AND ${activeActorSql(user, sql.raw('access_target.org_id'))}
      AND ${anyGrant([{ guard: sql`access_drive.frozen_at IS NULL`, grants: [folderGrantOn(user, accessDrive,
        folderAncestorsSql({ folderId: sql.raw('access_target_folder.id') }), sql.raw('access_target.space_id'))] }], 'view')})`;
}

/**
 * The chat folders that grant on the document `documentId` of `orgId`: each
 * live link of its drive (unfrozen, live) to a live folder the document sits
 * under, with the chat, its role and the folder. The same reach as the
 * folder rule (folderGrantOn over folderAncestorsSql), before anyone's seat:
 * who the link names, not who holds it. For "Who has access", mention reach
 * and access-request reviewers.
 */
export function documentFolderLinksQuery(orgId: string, documentId: string): SQL {
  return sql`SELECT access_folder_link.id AS link_id, access_folder_link.principal_id AS space_id, access_folder_link.role,
      access_linked_folder.id AS folder_id, access_linked_folder.name AS folder_name
    FROM documents access_doc
    JOIN drives access_drive ON access_drive.id = access_doc.drive_id AND access_drive.org_id = access_doc.org_id
    JOIN doc_folder_links access_folder_link ON access_folder_link.drive_id = access_drive.id AND access_folder_link.principal_type = 'space'
    JOIN doc_folders access_linked_folder ON access_linked_folder.id = access_folder_link.folder_id
      AND access_linked_folder.drive_id = access_drive.id AND access_linked_folder.is_deleted = false
    JOIN spaces access_folder_chat ON access_folder_chat.id = access_folder_link.principal_id AND access_folder_chat.org_id = access_drive.org_id
    WHERE access_doc.id = ${documentId} AND access_doc.org_id = ${orgId} AND access_doc.is_deleted = false
      AND access_drive.is_deleted = false AND access_drive.frozen_at IS NULL
      AND access_folder_link.folder_id IN ${folderAncestorsSql({ documentId: sql.raw('access_doc.id') })}`;
}

/**
 * For a query over the `drives` table (not aliased): the private drives of
 * `orgId` that `userId`, an active human owner or admin there, sees listed
 * and may manage the members of, whether or not they can open them (F4).
 * Never a personal or frozen drive. A drive that is also visible to them
 * (visibleDriveCondition) is listed as visible.
 */
export function adminListedDriveCondition(userId: string, orgId: string): SQL {
  return sql`(${drives.org_id} = ${orgId} AND ${drives.is_deleted} = false
    AND ${drives.kind} = 'private' AND ${drives.frozen_at} IS NULL
    AND EXISTS (SELECT 1 FROM org_members access_admin JOIN users access_admin_user ON access_admin_user.id = access_admin.user_id
      WHERE access_admin.org_id = ${orgId} AND access_admin.user_id = ${userId} AND access_admin.is_active = true
        AND access_admin.role IN ('owner', 'admin') AND access_admin_user.kind = 'human'))`;
}

/**
 * For a query over the `drives` table (not aliased): the live private drives
 * of `orgId` that nobody manages (spec 5.2; consult rule C5, F6): no `full`
 * member row held in their own name by someone who can act in the workspace
 * (activeActorSql: an active member, or an agent user whose employee is
 * active). A chat holding `full` doesn't count: a manager is a person. So a
 * drive whose last manager left is listed. Frozen drives are left out: the
 * owner hands them on instead.
 */
export function driveWithoutManagerCondition(orgId: string): SQL {
  return sql`(${drives.org_id} = ${orgId} AND ${drives.is_deleted} = false
    AND ${drives.kind} = 'private' AND ${drives.frozen_at} IS NULL
    AND NOT EXISTS (SELECT 1 FROM drive_members access_manager
      WHERE access_manager.drive_id = ${drives.id} AND access_manager.principal_type = 'user' AND access_manager.role = 'full'
        AND ${activeActorSql(sql.raw('access_manager.principal_id'), orgId)}))`;
}

/** The statement spaceMembersWhoCannotOpen runs. Exported for its planning test. */
export function spaceMembersWhoCannotOpenQuery(orgId: string, spaceId: string, documentId: string): SQL {
  const seat = sql.raw('cannot_open_seat.user_id');
  return sql`SELECT cannot_open_seat.user_id,
      (cannot_open_member.role = 'guest' AND cannot_open_user.kind = 'human') AS guest
    FROM space_members cannot_open_seat
    JOIN spaces cannot_open_chat ON cannot_open_chat.id = cannot_open_seat.space_id
    JOIN org_members cannot_open_member ON cannot_open_member.org_id = cannot_open_chat.org_id
      AND cannot_open_member.user_id = cannot_open_seat.user_id
    JOIN users cannot_open_user ON cannot_open_user.id = cannot_open_seat.user_id
    WHERE cannot_open_seat.space_id = ${spaceId} AND cannot_open_chat.org_id = ${orgId}
      AND ${activeActorSql(seat, orgId)}
      AND NOT ${documentIdVisibleSql(seat, orgId, sql`${documentId}`, 'view')}
    ORDER BY cannot_open_seat.user_id`;
}

/**
 * canHoldDocumentAccess as a condition, for a statement over many people
 * (the remove dialog's replacement picker, F6): `userId` is a column of the
 * statement under an alias that isn't `access_*`.
 */
export function canHoldDocumentAccessSql(userId: SQL, orgId: string): SQL {
  return activeActorSql(userId, orgId);
}

/**
 * The statement documentViewers runs. Exported for its planning test.
 *
 * A document's viewers are its drive's viewers and the people its shares
 * reach (documentGrants). So:
 * - each drive's viewers are found once: its candidates (every active member
 *   of the workspace for an open drive, else the people its members name and
 *   the people in its member chats) held to the drive check;
 * - each document's share candidates (people, and the people in shared
 *   chats), and the people in the chats with a folder of its drive (a
 *   superset of those its chat folders reach), are held to the full document
 *   check.
 * Frozen drives, inactive members, paused employees, agent users without a
 * grant and chats of another workspace give nothing.
 *
 * Rows, kept apart so a large open drive costs one row per viewer, not per
 * document and viewer: a document with its drive and no user; a drive viewer
 * (no document); a share viewer (no drive).
 */
export function documentViewersQuery(orgId: string, documentIds: readonly string[]): SQL {
  const person = sql.raw('viewer_person.user_id');
  return sql`WITH viewer_target AS (
      SELECT viewer_doc.id AS document_id, viewer_doc.drive_id
      FROM documents viewer_doc
      JOIN drives viewer_drive ON viewer_drive.id = viewer_doc.drive_id AND viewer_drive.org_id = viewer_doc.org_id
      WHERE viewer_doc.org_id = ${orgId} AND viewer_doc.id = ANY(${sql.param([...documentIds])}::text[])
        AND viewer_doc.is_deleted = false AND viewer_drive.is_deleted = false${andSpreadsheetsHiddenSql(sql.raw('viewer_doc.kind'))}
    )
    SELECT viewer_target.document_id, viewer_target.drive_id, NULL::text AS user_id FROM viewer_target
    UNION ALL
    SELECT NULL::text, viewer_home.id, viewer_person.user_id
    FROM drives viewer_home
    CROSS JOIN LATERAL (
      SELECT viewer_open.user_id FROM org_members viewer_open
        WHERE viewer_home.kind = 'open' AND viewer_open.org_id = viewer_home.org_id AND viewer_open.is_active = true
      UNION
      SELECT viewer_member.principal_id FROM drive_members viewer_member
        WHERE viewer_member.drive_id = viewer_home.id AND viewer_member.principal_type = 'user'
      UNION
      SELECT viewer_chat_seat.user_id FROM drive_members viewer_chat
        JOIN space_members viewer_chat_seat ON viewer_chat_seat.space_id = viewer_chat.principal_id
        WHERE viewer_chat.drive_id = viewer_home.id AND viewer_chat.principal_type = 'space'
    ) viewer_person
    WHERE viewer_home.org_id = ${orgId} AND viewer_home.id IN (SELECT viewer_target.drive_id FROM viewer_target)
      AND ${driveIdVisibleSql(person, orgId, sql.raw('viewer_home.id'), 'view')}
    UNION ALL
    SELECT viewer_target.document_id, NULL::text, viewer_person.user_id
    FROM viewer_target
    CROSS JOIN LATERAL (
      SELECT viewer_share.principal_id AS user_id FROM document_shares viewer_share
        WHERE viewer_share.document_id = viewer_target.document_id AND viewer_share.principal_type = 'user'
      UNION
      SELECT viewer_share_seat.user_id FROM document_shares viewer_chat_share
        JOIN space_members viewer_share_seat ON viewer_share_seat.space_id = viewer_chat_share.principal_id
        WHERE viewer_chat_share.document_id = viewer_target.document_id AND viewer_chat_share.principal_type = 'space'
      UNION
      SELECT viewer_folder_seat.user_id FROM doc_folder_links viewer_folder_link
        JOIN space_members viewer_folder_seat ON viewer_folder_seat.space_id = viewer_folder_link.principal_id
        WHERE viewer_folder_link.drive_id = viewer_target.drive_id AND viewer_folder_link.principal_type = 'space'
    ) viewer_person
    WHERE ${documentIdVisibleSql(person, orgId, sql.raw('viewer_target.document_id'), 'view')}`;
}
