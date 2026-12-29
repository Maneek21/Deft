import {and, eq, sql, type SQL} from 'drizzle-orm';
import {agentActions, messages, projects, spaceMembers, spaces, tasks, wikiPages} from '@deft/db/schema';
import {db} from './db.js';
import {loadActionRequesterId, type RequesterActionRow} from './agent-action-requester.js';
import {resolveSpaceTargetFromRows} from './resolve-space-target.js';
import {requireSpaceMembership} from './space-membership.js';
import {visibleTaskCondition} from './task-visibility.js';
import {resolveVisibleWikiSlugs, writableWikiPageCondition} from './wiki-visibility.js';
import {captureEvidenceAvailableSql} from './capture-evidence.js';
import {documentRoleFor} from './document-access.js';
import {planOnceEnd} from './plan-once.js';
import type {SpaceReaderOptions} from './space-visibility.js';
import {fullWorkspaceViewSql} from './people-visibility-sql.js';
import {getActiveOrgMembership} from './org-membership.js';
export function visibleCaptureActionSql(user: { id: string | SQL; org_id: string | SQL }, options?: SpaceReaderOptions) {
  return sql`(
    ${agentActions.source} IS DISTINCT FROM 'defty_capture'
    OR (
      ${captureEvidenceAvailableSql(sql`${agentActions.params}->'metadata'`, user.org_id,
        sql`coalesce(${agentActions.params}->>'source_space_id', ${agentActions.params}->>'space_id')`, user.id, options)}
      AND
      (
        COALESCE(
          ${agentActions.params}->>'source_space_id',
          ${agentActions.params}->>'origin_space_id',
          ${agentActions.params}->>'space_id'
        ) IS NULL
        OR EXISTS (
          SELECT 1
          FROM space_members agent_capture_sm
          INNER JOIN spaces agent_capture_s
            ON agent_capture_s.id = agent_capture_sm.space_id
          WHERE agent_capture_sm.space_id = COALESCE(
              ${agentActions.params}->>'source_space_id',
              ${agentActions.params}->>'origin_space_id',
              ${agentActions.params}->>'space_id'
            )
            AND agent_capture_sm.user_id = ${user.id}
            AND agent_capture_s.org_id = ${user.org_id}
            AND agent_capture_s.is_archived = false${planOnceEnd(options)}
        )
      )
      AND (
        ${agentActions.params}->>'source_message_id' IS NULL
        OR EXISTS (
          SELECT 1
          FROM messages agent_capture_m
          INNER JOIN space_members agent_capture_msg_sm
            ON agent_capture_msg_sm.space_id = agent_capture_m.space_id
          INNER JOIN spaces agent_capture_msg_s
            ON agent_capture_msg_s.id = agent_capture_m.space_id
          WHERE agent_capture_m.id = ${agentActions.params}->>'source_message_id'
            AND agent_capture_m.org_id = ${user.org_id}
            AND agent_capture_m.is_deleted = false
            AND agent_capture_msg_sm.user_id = ${user.id}
            AND agent_capture_msg_s.org_id = ${user.org_id}
            AND agent_capture_msg_s.is_archived = false
            AND (
              COALESCE(
                ${agentActions.params}->>'source_space_id',
                ${agentActions.params}->>'origin_space_id',
                ${agentActions.params}->>'space_id'
              ) IS NULL
              OR agent_capture_m.space_id = COALESCE(
                ${agentActions.params}->>'source_space_id',
                ${agentActions.params}->>'origin_space_id',
                ${agentActions.params}->>'space_id'
              )
            )${planOnceEnd(options)}
        )
      )
    )
  )`;
}

function stringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field.trim() ? field : null;
}

/**
 * Undo authority (C01). The caller must be the action's requester or an org
 * owner/admin, AND must still be able to see the object the undo would change
 * (task visibility for task actions, space membership for posted messages).
 * Callers answer `false` exactly like a missing action. The undo passes its
 * transaction, to ask again on the row it holds.
 */
export async function canUndoAgentAction(
  user: { id: string; org_id: string; role?: string },
  action: RequesterActionRow & { action: string; result: unknown; before_state: unknown },
  executor: Pick<typeof db, 'select' | 'execute'> = db,
): Promise<boolean> {
  const requester = await loadActionRequesterId(action, executor) === user.id;
  if (!requester && user.role !== 'owner' && user.role !== 'admin') return false;

  switch (action.action) {
    case 'create_task':
    case 'update_task_status':
    case 'assign_task': {
      const taskId = stringField(action.before_state, 'task_id') ?? stringField(action.result, 'task_id');
      if (!taskId) return true;
      const [task] = await executor.select({ id: tasks.id }).from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.project_id))
        .where(and(eq(tasks.id, taskId), eq(tasks.org_id, user.org_id), visibleTaskCondition(user.id)))
        .limit(1);
      return Boolean(task);
    }
    case 'post_message': {
      const messageId = stringField(action.result, 'message_id');
      if (!messageId) return true;
      const [message] = await executor.select({ space_id: messages.space_id }).from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.org_id, user.org_id)))
        .limit(1);
      return Boolean(message && await requireSpaceMembership(message.space_id, user.id, user.org_id, executor));
    }
    default:
      return true;
  }
}

const INVALID_TARGET = 'Invalid action target';

function optionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

/**
 * Spaces in the org the actor belongs to. Posting is limited to active
 * spaces (as the post_message executor always was); canvas, knowledge and
 * space-note writes follow their HTTP routes, which authorize by membership
 * alone, so archived spaces are included for them.
 */
export async function memberSpaces(orgId: string, userId: string, includeArchived = false, executor: Pick<typeof db, 'select'> = db) {
  return executor.select({ id: spaces.id, name: spaces.name, type: spaces.type, is_archived: spaces.is_archived })
    .from(spaces)
    .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, userId)))
    .where(and(eq(spaces.org_id, orgId), includeArchived ? undefined : eq(spaces.is_archived, false)));
}

/** Whether a Knowledge entry was proposed for another space than the one its name means now (`wikiProposalTargetValues`). */
export function proposedForAnotherSpace(beforeState: unknown, spaceId: unknown): boolean {
  const kept = beforeState && typeof beforeState === 'object' ? (beforeState as Record<string, unknown>).space_id : null;
  return typeof kept === 'string' && kept !== spaceId;
}

export type NativeActionTarget = { params: Record<string, any> } | { error: string };

/**
 * Execution-time target authorization for native writes (C03). Rejects
 * malformed target types, then resolves ONE target among the targets the
 * acting principal (the user the action runs for, or the employee's user)
 * may use under the HTTP route's rule: wiki page visibility, or membership of
 * the target space. Name lookups only consider the actor's own spaces, so an
 * answer never depends on, or reveals, a space the actor cannot see. The
 * returned params carry the authorized space id, and the executor uses that
 * id instead of repeating the name search. Caller-supplied resolved ids are
 * dropped. Actions this does not govern pass through unchanged. `roomsOf` is
 * for a reader that resolves many names at once (lib/approval-review-facts.ts).
 */
export async function authorizeNativeActionTarget(
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  roomsOf: typeof memberSpaces = memberSpaces,
): Promise<NativeActionTarget> {
  switch (action) {
    case 'post_message': {
      if (!optionalString(params.space_id) || !optionalString(params.resolved_space_id)
        || !optionalString(params.space_name)) return { error: INVALID_TARGET };
      const resolved = resolveSpaceTargetFromRows(await roomsOf(orgId, userId), {
        spaceId: params.space_id ?? params.resolved_space_id,
        spaceName: params.space_name,
      });
      if (resolved.status !== 'resolved') return { error: resolved.message };
      return { params: { ...params, space_id: resolved.space.id, resolved_space_id: resolved.space.id } };
    }
    case 'add_knowledge':
    case 'write_canvas': {
      const next = { ...params };
      delete next.resolved_space_id;
      if (action === 'write_canvas' && (params.space_name === undefined || params.space_name === null)) {
        return { params: next };
      }
      if (typeof params.space_name !== 'string') return { error: INVALID_TARGET };
      const bare = (name: string) => name.trim().replace(/^#+/, '').trim();
      const spaceName = bare(params.space_name);
      if (!spaceName) return action === 'write_canvas' ? { params: next } : { error: INVALID_TARGET };
      // Who reads what is written depends on the space, so a part of a name is not taken for it. A # before it is no part of
      // it, unless that tells two spaces apart.
      const rooms = (await roomsOf(orgId, userId, true)).filter((space) => bare(space.name).toLowerCase() === spaceName.toLowerCase());
      const written = rooms.filter((space) => space.name.trim().toLowerCase() === params.space_name.trim().toLowerCase());
      const candidates = written.length > 0 ? written : rooms;
      if (candidates.length === 0) return { error: `Space "${spaceName}" not found` };
      if (candidates.length > 1) return { error: `Space "${spaceName}" is the name of more than one space` };
      return { params: { ...next, resolved_space_id: candidates[0]!.id } };
    }
    case 'post_thread_reply': {
      if (!optionalString(params.parent_message_id)) return { error: INVALID_TARGET };
      const parentId = params.parent_message_id;
      if (!parentId) return { params };
      const [parent] = await db.select({ space_id: messages.space_id }).from(messages)
        .where(and(eq(messages.id, parentId), eq(messages.org_id, orgId), eq(messages.is_deleted, false)))
        .limit(1);
      return !parent || await requireSpaceMembership(parent.space_id, userId, orgId)
        ? { params }
        : { error: 'Parent message not found in this org' };
    }
    case 'edit_document': {
      // M7: the requester must still be able to open the document; the
      // writer checks edit again at write time (rule C2), and the
      // suggestion's executor its own rules (lib/document-suggestions.ts).
      if (typeof params.document_id !== 'string' || !params.document_id) return { error: INVALID_TARGET };
      return (await documentRoleFor(userId, orgId, params.document_id))
        ? { params }
        : { error: 'Document not found' };
    }
    case 'create_document': {
      // M7: ids only; createDocumentInTx checks the drive, folder and parent page under its locks.
      if (!optionalString(params.drive_id) || !optionalString(params.folder_id) || !optionalString(params.parent_document_id)) {
        return { error: INVALID_TARGET };
      }
      return { params };
    }
    case 'create_note': {
      if (params.visibility === 'org') {
        const membership = await getActiveOrgMembership(orgId, userId);
        if (!membership || membership.role === 'guest') {
          return { error: 'Guests cannot create organization-wide notes.' };
        }
      }
      if (params.visibility !== 'space') return { params };
      if (!optionalString(params.visibility_space_id)) return { error: INVALID_TARGET };
      if (!params.visibility_space_id) return { params };
      const [space] = await db.select({ id: spaces.id }).from(spaces).where(and(
        eq(spaces.id, params.visibility_space_id),
        eq(spaces.org_id, orgId),
      )).limit(1);
      return space && await requireSpaceMembership(space.id, userId, orgId)
        ? { params }
        : { error: 'I could not verify access to the target space for this note.' };
    }
    case 'wiki_write': {
      if (!optionalString(params.slug)) return { error: INVALID_TARGET };
      const related = params.related_slugs;
      if (related !== undefined && related !== null
        && !(Array.isArray(related) && related.every((slug: unknown) => typeof slug === 'string'))) {
        return { error: INVALID_TARGET };
      }
      const writable = writableWikiPageCondition(userId, orgId);
      if (params.slug) {
        // A deleted page passes here, so its executor answers that it is no longer available.
        const slug = params.slug as string;
        const pages = await db.select({ id: wikiPages.id }).from(wikiPages)
          .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, slug)));
        const visible = pages.length === 0 ? [] : await db.select({ id: wikiPages.id }).from(wikiPages)
          .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, slug), writable));
        if (pages.length === 0 || visible.length !== pages.length) return { error: `Wiki page "${slug}" not found` };
      }
      const resolved = await resolveVisibleWikiSlugs(db, orgId, writable, (related ?? []) as string[]);
      if ('notFoundSlug' in resolved) return { error: `Wiki page "${resolved.notFoundSlug}" not found` };
      return { params };
    }
    default:
      return { params };
  }
}
