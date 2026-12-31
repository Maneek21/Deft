import { taskLinkRefusal } from '../lib/deleted-project.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { boundedTextIdSchema, projectNameSchema } from '../lib/input-text.js';
import { eq, and, desc, getTableColumns, gt, sql, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { loadMessageForMember } from '../lib/space-membership.js';
import { db } from '../lib/db.js';
import { avatarInRows } from '../lib/avatar-address.js';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { orgMembers, projects, tasks, taskLabels, labels, users, taskActivity } from '@deft/db/schema';
import { emitToUser, emitOrgTaskEvent } from '../socket.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { enqueueSavedNativeMentionPublication } from '../lib/native-mentions.js';
import { taskAliasColumns, visibleTaskCondition, visibleTaskSql } from '../lib/task-visibility.js';
import { noticeSenderName, peopleViewer, visiblePersonIds, type PeopleViewer } from '../lib/people-visibility.js';
import { GUEST_PROJECT_CREATE_REFUSAL, insertProject, projectNamingSchema, PROJECT_PREFIX_TAKEN } from '../lib/project-create.js';
import { newestProjectUpdates } from '../lib/project-updates.js';
import { projectOrder } from '../lib/project-order.js';
import { canAddTasksToProjectSql, projectAliasColumns, projectHiddenFromGuestSql, toldProjectDescriptionSql, visibleListedProjectSql, visibleProjectSql } from '../lib/project-visibility.js';
import { taskAddRefusal } from '../lib/resolve-project-target.js';
import { holdNamedPeopleInTx, leadChangeWriteCondition, projectLeadChangeRefusal } from '../lib/project-lead.js';
import { personalAccountRefusal } from '../lib/agent-management.js';
import { GUEST_PROJECT_EDIT_REFUSAL, projectLifecycleRefusal, projectLifecycleWriteCondition } from '../lib/project-lifecycle.js';
import { withoutHiddenParent } from '../lib/task-parent-projection.js';
import { holdAndValidateTaskParentForCreate, normalizeTaskParentId } from '../lib/task-parent.js';
import { parseTaskListQuery, taskListIdsSql } from '../lib/task-list-query.js';
import {
  getProjectResolvedConfig,
} from '../lib/project-resolved-config.js';
import { reserveNextTaskNumber } from '../lib/task-numbering.js';
import { blockersByTask } from '../lib/task-blockers.js';
import { newTaskPlaceSql } from '../lib/task-place.js';
import { newTaskChanges, startTaskRules } from '../lib/task-rules.js';
import { assigneeRefusal, resolveAssignableAssigneeId } from '../lib/resolve-assignee.js';
import { createNotificationIfAllowed } from '../lib/notification-policy.js';
import { taskDispatchNotice, type TaskDispatchNotice } from '../lib/agent-access-hint.js';
import { dispatchAgentEmployeeTask } from '../lib/dispatch-agent-task.js';
import {
  persistTaskDispatchNoticeIfCurrent,
  readTaskDispatchNotice,
  stripReservedAssignmentRevisionKey,
  withTaskAssignmentRevision,
  withoutTaskAssignmentMetadata,
} from '../lib/task-assignment-revision.js';
import { taskPrioritySchema, taskStatusSchema } from '../lib/task-priority.js';
import { signOffMarkSql } from '../lib/task-sign-off-sql.js';
import { additionalAssigneesByTask, hydrateTaskListAvatars } from '../lib/task-additional-assignees.js';

export const projectRoutes = new Hono();

// GET /api/projects — list all projects for current org
// Query flags:
//   ?include_archived=true  — include is_archived=true rows (default: exclude)
//   ?space_id=…             — add linked_to_space: the project is linked to that chat, which the reader is in
// Each project has newest_update (or null) and can_post_update, by the rules of lib/project-updates.ts.
// Soft-deleted rows (is_deleted=true) are always excluded from this endpoint.
// See GET /api/projects/recently-deleted for the 7-day recovery window.
projectRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const includeArchived = c.req.query('include_archived') === 'true';
    const spaceId = c.req.query('space_id');
    // A guest is not shown a project's task counter (it counts every task ever
    // made there, including those hidden from them: lib/task-visibility.ts).
    const viewer = await peopleViewer(user.org_id, user.id);
    const guest = viewer.guest;
    const updates = newestProjectUpdates(viewer);

    const conditions = [
      eq(projects.org_id, user.org_id),
      // A guest sees only the projects connected to what they can see (lib/project-visibility.ts).
      visibleListedProjectSql(user.id, user.org_id),
      eq(projects.is_deleted, false),
    ];
    if (!includeArchived) {
      conditions.push(eq(projects.is_archived, false));
    }

    const result = await db.select({
      id: projects.id,
      name: projects.name,
      description: toldProjectDescriptionSql(user.id, user.org_id),
      prefix: projects.prefix,
      icon: projects.icon,
      color: projects.color,
      lead_id: projects.lead_id,
      can_add_tasks: canAddTasksToProjectSql(user.id, projectAliasColumns('projects')),
      task_counter: projects.task_counter,
      is_archived: projects.is_archived,
      created_at: projects.created_at,
      newest: updates.columns,
      ...(spaceId ? { linked_to_space: sql<boolean>`EXISTS (
        SELECT 1 FROM project_spaces link
        JOIN space_members reader ON reader.space_id = link.space_id AND reader.user_id = ${user.id}
        WHERE link.project_id = "projects"."id" AND link.space_id = ${spaceId}
      )` } : {}),
    })
      .from(projects)
      .leftJoinLateral(updates.newest, updates.on)
      .leftJoin(users, updates.writer)
      .where(and(...conditions))
      .orderBy(...projectOrder);

    // The tasks this person may see, counted for all listed projects in one statement.
    const counts = result.length > 0
      ? await db.select({
          project_id: tasks.project_id,
          total: sql<number>`count(*)::int`,
          done: sql<number>`(count(*) filter (where ${tasks.status} = 'done'))::int`,
        })
          .from(tasks)
          .where(and(
            eq(tasks.org_id, user.org_id),
            sql`${tasks.project_id} = any(${sql.param(result.map((project) => project.id))}::text[])`,
            eq(tasks.is_deleted, false),
            visibleTaskSql(user.id, undefined, user.org_id),
          ))
          .groupBy(tasks.project_id)
      : [];
    const countsOf = new Map(counts.map((row) => [row.project_id, row]));

    return c.json(await toldProjects(viewer, result.map(({ newest, ...project }) => ({
      ...project,
      ...updates.of(newest, project),
      total_tasks: countsOf.get(project.id)?.total ?? 0,
      done_tasks: countsOf.get(project.id)?.done ?? 0,
    }))));
  } catch (err) {
    console.error('Failed to fetch projects:');
    return c.json({ error: 'Failed to fetch projects', code: 'INTERNAL_ERROR' }, 500);
  }
});

/** Every column of a project of the reader's workspace, with the description as they are told it. */
const toldProjectColumns = (user: { id: string; org_id: string }) => ({ ...getTableColumns(projects), description: toldProjectDescriptionSql(user.id, user.org_id) });

/**
 * A project as its reader is told of it. A guest is not shown the task counter, which counts every task ever made there,
 * including those hidden from them (lib/task-visibility.ts), nor who leads it when they don't share a room with them.
 */
async function toldProjects<T extends { lead_id: string | null }>(viewer: PeopleViewer, rows: T[]): Promise<T[]> {
  if (!viewer.guest) return rows;
  const seen = rows.some((row) => row.lead_id) ? await visiblePersonIds(viewer) : null;
  return rows.map((row) => ({ ...row, task_counter: null, lead_id: row.lead_id && (!seen || seen.has(row.lead_id)) ? row.lead_id : null }));
}

// GET /api/projects/recently-deleted — soft-deleted projects within the 7-day
// recovery window. Surfaced in Settings to let users restore before the row
// is hard-purged (purge is a separate cron, out of scope for task 5.8).
projectRoutes.get('/recently-deleted', async (c) => {
  try {
    const user = c.get('user');
    const guest = (await peopleViewer(user.org_id, user.id)).guest;

    const result = await db.select({
      id: projects.id,
      name: projects.name,
      prefix: projects.prefix,
      color: projects.color,
      // Its lead may restore it too, never a guest (lib/project-lifecycle.ts).
      lead_id: guest ? sql<string | null>`NULL::text` : projects.lead_id,
      deleted_at: projects.deleted_at,
    })
      .from(projects)
      .where(
        and(
          eq(projects.org_id, user.org_id),
          visibleProjectSql(user.id),
          eq(projects.is_deleted, true),
          // Postgres: deleted_at > NOW() - interval '7 days'
          gt(projects.deleted_at, sql`NOW() - INTERVAL '7 days'`),
        )
      )
      .orderBy(desc(projects.deleted_at));

    return c.json(result);
  } catch (err) {
    console.error('Failed to fetch recently-deleted projects:');
    return c.json({ error: 'Failed to fetch recently-deleted', code: 'INTERNAL_ERROR' }, 500);
  }
});

async function isActiveProjectLead(orgId: string, userId: string): Promise<boolean> {
  const [newLead] = await db.select({ id: orgMembers.id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).limit(1);
  return !!newLead;
}

const PROJECT_LEAD_REFUSAL = { error: 'The lead must be an active member of this workspace', code: 'VALIDATION_ERROR' } as const;

const createProjectSchema = projectNamingSchema.extend({
  description: z.string().optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
  lead_id: boundedTextIdSchema.or(z.literal('')).transform(value => value.trim() ? value : null).optional(),
});

// POST /api/projects — create project
projectRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const parsed = createProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const { name, prefix, description, icon, color, lead_id } = parsed.data;

    // A guest cannot create a project, with or without a lead: they see only
    // the projects connected to what they can see (lib/project-visibility.ts),
    // which a new project with no room, task or lead is not, and the prefix
    // check below would tell them which prefixes other projects use. The
    // role is read from org_members, not the session.
    if ((await peopleViewer(user.org_id, user.id)).guest) {
      return c.json(GUEST_PROJECT_CREATE_REFUSAL, 403);
    }

    if (lead_id && !(await isActiveProjectLead(user.org_id, lead_id))) return c.json(PROJECT_LEAD_REFUSAL, 400);
    const personal = lead_id ? await personalAccountRefusal(db, user.org_id, [lead_id], user.id, 'project') : null;
    if (personal) return c.json({ error: personal, code: 'FORBIDDEN' }, 403);

    const project = await db.transaction(async (tx) => {
      if (lead_id) {
        if (!(await holdNamedPeopleInTx(tx, user.org_id, [lead_id]))) return 'gone' as const;
        // Somebody who is made a guest at this moment does not start one and lead it.
        if ((await peopleViewer(user.org_id, user.id, tx)).guest) return 'refused' as const;
      }
      return insertProject(tx, {
        org_id: user.org_id,
        name,
        prefix,
        description: description || null,
        icon: icon || null,
        color: color || null,
        lead_id: lead_id || null,
      });
    });
    if (project === 'gone') return c.json(PROJECT_LEAD_REFUSAL, 400);
    if (project === 'refused') return c.json(GUEST_PROJECT_CREATE_REFUSAL, 403);
    if (!project) return c.json(PROJECT_PREFIX_TAKEN, 409);

    return c.json(project, 201);
  } catch (err) {
    console.error('Failed to create project:');
    return c.json({ error: 'Failed to create project', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Register before GET /:id so the generic detail route cannot swallow it.
projectRoutes.get('/:id/tasks', listProjectTasks);

// GET /api/projects/:id — get single project with task counts per status
projectRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');

    const [project] = await db.select(toldProjectColumns(user))
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          eq(projects.org_id, user.org_id),
          // A deleted project is not found (restore it from Settings);
          // an archived one still opens.
          eq(projects.is_deleted, false),
          visibleProjectSql(user.id),
        )
      )
      .limit(1);

    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    // Get task counts per status
    const statusCounts = await db.select({
      status: tasks.status,
      count: sql<number>`count(*)::int`,
    })
      .from(tasks)
      .where(
        and(
          eq(tasks.project_id, projectId),
          eq(tasks.is_deleted, false),
          visibleTaskSql(user.id),
        )
      )
      .groupBy(tasks.status);

    const task_counts: Record<string, number> = {
      backlog: 0,
      todo: 0,
      in_progress: 0,
      in_review: 0,
      done: 0,
      cancelled: 0,
    };

    for (const row of statusCounts) {
      task_counts[row.status] = row.count;
    }

    const [told] = await toldProjects(await peopleViewer(user.org_id, user.id), [project]);
    return c.json({ ...told, task_counts });
  } catch (err) {
    console.error('Failed to fetch project:');
    return c.json({ error: 'Failed to fetch project', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/projects/:id/velocity — rolling weekly completion velocity
projectRoutes.get('/:id/velocity', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');
    const weeksParam = c.req.query('weeks') ?? '8';
    const weeks = /^\d{1,3}$/.test(weeksParam) ? Number(weeksParam) : NaN;
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 520) {
      return c.json({ error: 'weeks must be a whole number from 1 to 520', code: 'VALIDATION_ERROR' }, 400);
    }

    const result = await db.execute(sql`
      SELECT
        date_trunc('week', ta.created_at)::text as week_start,
        count(DISTINCT ta.task_id)::int as completed
      FROM task_activity ta
      JOIN tasks t ON ta.task_id = t.id
      WHERE t.project_id = ${projectId}
        AND t.org_id = ${user.org_id}
        AND ta.action = 'status_changed'
        AND ta.new_value = 'done'
        AND ta.created_at > NOW() - make_interval(weeks => ${weeks})
        AND ${visibleTaskSql(user.id, taskAliasColumns('t'))}
        -- A project a guest may not see counts nothing, like a missing one (lib/project-visibility.ts).
        AND NOT ${projectHiddenFromGuestSql(user.id, sql`t.project_id`, sql`t.org_id`)}
      GROUP BY date_trunc('week', ta.created_at)
      ORDER BY week_start
    `);

    const rows = (result as any).rows ?? result;
    const velocity = Array.isArray(rows) ? rows.map((r: any) => ({
      week: r.week_start,
      completed: Number(r.completed),
    })) : [];

    const avg = velocity.length > 0
      ? Math.round(velocity.reduce((s: number, v: any) => s + v.completed, 0) / velocity.length * 10) / 10
      : 0;

    return c.json({ velocity, average: avg, weeks });
  } catch (err) {
    console.error('Failed to fetch velocity:');
    return c.json({ error: 'Failed to fetch velocity', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ UPDATE / ARCHIVE / SOFT-DELETE / RESTORE (Task 5.8) ═══

const updateProjectSchema = z.object({
  name: projectNameSchema.optional(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  lead_id: z.string().nullable().optional(),
  is_archived: z.boolean().optional(),
  /** What the sender saw in these fields: a change made by somebody else meanwhile is answered with 409, not written over. */
  expected: z.object({ name: z.string(), description: z.string().nullable(), color: z.string().nullable() }).partial().strict().optional(),
}).strict();

const TEXT_FIELDS = ['name', 'description', 'color'] as const;
type ProjectTexts = Partial<Record<(typeof TEXT_FIELDS)[number], string | null>>;

/** The fields of `updates` that hold neither what the sender saw nor the new value, with what they hold; null when there is none. */
function changedMeanwhile(held: ProjectTexts, expected: ProjectTexts, updates: ProjectTexts): ProjectTexts | null {
  const changed = TEXT_FIELDS.filter((field) => expected[field] !== undefined && updates[field] !== undefined
    && ![expected[field], updates[field]].some((value) => (value || null) === (held[field] || null)));
  return changed.length > 0 ? Object.fromEntries(changed.map((field) => [field, held[field] ?? null])) : null;
}

// PATCH /api/projects/:id — partial update of name/color/description/lead/
// icon/is_archived. `prefix` is immutable after creation (task IDs depend on
// it). Soft-delete state (is_deleted) is changed only via DELETE + restore.
projectRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = updateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    // Empty patch is a no-op but we still return the current row so clients
    // have a consistent shape to work with.
    const { expected = {}, ...updates } = parsed.data;
    const hasChanges = Object.keys(updates).length > 0;

    // Verify project belongs to user's org (and isn't already soft-deleted).
    const [existing] = await db.select(toldProjectColumns(user))
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          eq(projects.org_id, user.org_id),
          visibleProjectSql(user.id),
          eq(projects.is_deleted, false),
        )
      )
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    const viewer = await peopleViewer(user.org_id, user.id), guestEditor = viewer.guest;
    if (!hasChanges) {
      return c.json((await toldProjects(viewer, [existing]))[0]);
    }

    // Archiving or unarchiving is for an owner, an admin or the current lead,
    // never a guest (lib/project-lifecycle.ts); other edits stay open. The
    // flag it already has is not a change, so an edit form that resends it
    // is not refused.
    if (updates.is_archived !== undefined && updates.is_archived === existing.is_archived) delete updates.is_archived;
    const archiveChanging = updates.is_archived !== undefined;
    if (archiveChanging) {
      const refusal = await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id);
      if (refusal) return c.json(refusal, 403);
    }

    // A project's lead reads all of its tasks, restricted ones included
    // (lib/task-visibility.ts), so only an owner, an admin or the current
    // lead may change who leads it, and never a guest (lib/project-lead.ts).
    // An unchanged lead is not written, so a stale form never puts back a
    // lead someone else has since changed. A change is applied only while the
    // lead is still the one it was authorized against (409 otherwise). A
    // blank lead id means no lead.
    if (typeof updates.lead_id === 'string' && !updates.lead_id.trim()) updates.lead_id = null;
    const leadChanging =updates.lead_id !== undefined && (updates.lead_id ?? null) !== existing.lead_id;
    if (updates.lead_id !== undefined && !leadChanging) delete updates.lead_id;
    if (leadChanging) {
      const refusal = await projectLeadChangeRefusal(user.org_id, user.id, existing.lead_id);
      if (refusal) return c.json(refusal, 403);
      // The new lead is an active member of this workspace, and a personal agent only by its owner's choice.
      if (updates.lead_id) {
        if (!(await isActiveProjectLead(user.org_id, updates.lead_id))) return c.json(PROJECT_LEAD_REFUSAL, 400);
        const personal = await personalAccountRefusal(db, user.org_id, [updates.lead_id], user.id, 'project');
        if (personal) return c.json({ error: personal, code: 'FORBIDDEN' }, 403);
      }
    }
    if (Object.keys(updates).length === 0) {
      return c.json((await toldProjects(viewer, [existing]))[0]);
    }
    // A guest who gets here is changing the project's details.
    if (guestEditor) return c.json(GUEST_PROJECT_EDIT_REFUSAL, 403);

    const fieldChanged = (current: ProjectTexts) => c.json({ error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current }, 409);
    const compared = TEXT_FIELDS.filter((field) => expected[field] !== undefined && updates[field] !== undefined);
    let held: ProjectTexts = existing;
    const write = () => db.transaction(async (tx) => {
      if (updates.lead_id && !(await holdNamedPeopleInTx(tx, user.org_id, [updates.lead_id]))) return 'gone' as const;
      const [row] = await tx.update(projects)
        .set(updates)
        .where(and(
          eq(projects.id, projectId),
          // Written only while these fields hold what was compared just now.
          ...compared.map((field) => sql`${projects[field]} IS NOT DISTINCT FROM ${held[field] ?? null}`),
          leadChanging ? leadChangeWriteCondition(user.org_id, user.id, existing.lead_id) : undefined,
          archiveChanging ? and(eq(projects.org_id, user.org_id), eq(projects.is_deleted, false), visibleProjectSql(user.id), projectLifecycleWriteCondition(user.org_id, user.id)) : undefined,
        ))
        .returning();
      return row;
    });
    let updated: typeof projects.$inferSelect | undefined;
    for (let attempt = 0; !updated; attempt += 1) {
      const changed = changedMeanwhile(held, expected, updates);
      if (changed) return fieldChanged(changed);
      if (attempt === 3) break;
      const written = await write();
      if (written === 'gone') return c.json(PROJECT_LEAD_REFUSAL, 400);
      updated = written;
      if (updated || compared.length === 0) break;
      const [now] = await db.select({ name: projects.name, description: projects.description, color: projects.color }).from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.org_id, user.org_id), visibleProjectSql(user.id), eq(projects.is_deleted, false)));
      if (!now) break;
      held = now;
    }
    if (!updated) {
      const refusal = (leadChanging ? await projectLeadChangeRefusal(user.org_id, user.id, existing.lead_id) : null)
        ?? (archiveChanging ? await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id) : null);
      if (refusal) return c.json(refusal, 403);
      return c.json({ error: leadChanging ? 'The project lead changed meanwhile; reload and try again' : 'The project changed meanwhile; reload and try again', code: 'CONFLICT' }, 409);
    }

    return c.json(updated);
  } catch (err) {
    console.error('Failed to update project:');
    return c.json({ error: 'Failed to update project', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/projects/:id — soft-delete. Sets is_deleted=true + deleted_at=NOW().
// Tasks remain in the DB for audit but stop appearing in list queries (they
// already filter by project, which is excluded once deleted). Recoverable
// within 7 days via POST /api/projects/:id/restore.
projectRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');

    const visibleLive = and(
      eq(projects.id, projectId),
      eq(projects.org_id, user.org_id),
      visibleProjectSql(user.id),
      eq(projects.is_deleted, false),
    );
    const [existing] = await db.select({ id: projects.id, lead_id: projects.lead_id })
      .from(projects)
      .where(visibleLive)
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    // Owner, admin or current lead only, never a guest (lib/project-lifecycle.ts),
    // checked again in the write itself.
    const refusal = await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id);
    if (refusal) return c.json(refusal, 403);

    const [deleted] = await db.update(projects)
      .set({ is_deleted: true, deleted_at: new Date() })
      .where(and(visibleLive, projectLifecycleWriteCondition(user.org_id, user.id)))
      .returning({ id: projects.id });
    if (!deleted) {
      const lateRefusal = await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id);
      if (lateRefusal) return c.json(lateRefusal, 403);
      return c.json({ error: 'The project changed meanwhile; reload and try again', code: 'CONFLICT' }, 409);
    }

    return c.body(null, 204);
  } catch (err) {
    console.error('Failed to delete project:');
    return c.json({ error: 'Failed to delete project', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/projects/:id/restore — reverse soft-delete within the 7-day
// recovery window. After 7 days the row is still restorable here if a purge
// hasn't run, but the UI only surfaces rows where deleted_at > NOW()-7d.
projectRoutes.post('/:id/restore', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');

    const visible = and(
      eq(projects.id, projectId),
      eq(projects.org_id, user.org_id),
      visibleProjectSql(user.id),
    );
    const [existing] = await db.select({ id: projects.id, is_deleted: projects.is_deleted, lead_id: projects.lead_id })
      .from(projects)
      .where(visible)
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    if (!existing.is_deleted) {
      return c.json({ error: 'Project is not deleted', code: 'NOT_DELETED' }, 400);
    }

    // Owner, admin or current lead only, never a guest (lib/project-lifecycle.ts),
    // checked again in the write itself.
    const refusal = await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id);
    if (refusal) return c.json(refusal, 403);

    const [restored] = await db.update(projects)
      .set({ is_deleted: false, deleted_at: null })
      .where(and(visible, eq(projects.is_deleted, true), projectLifecycleWriteCondition(user.org_id, user.id)))
      .returning();
    if (!restored) {
      const lateRefusal = await projectLifecycleRefusal(user.org_id, user.id, existing.lead_id);
      if (lateRefusal) return c.json(lateRefusal, 403);
      return c.json({ error: 'The project changed meanwhile; reload and try again', code: 'CONFLICT' }, 409);
    }

    // A guest is not shown the project's task counter (see GET /:id).
    return c.json((await peopleViewer(user.org_id, user.id)).guest ? { ...restored, task_counter: null } : restored);
  } catch (err) {
    console.error('Failed to restore project:');
    return c.json({ error: 'Failed to restore project', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ PROJECT-SCOPED TASK ROUTES ═══
// These match the frontend's expected URLs: /api/projects/:id/tasks

// Helper: get labels for a set of task IDs
async function getLabelsForTasks(taskIds: string[]) {
  if (taskIds.length === 0) return new Map<string, { id: string; name: string; color: string }[]>();

  const rows = await db.select({
    task_id: taskLabels.task_id,
    label_id: labels.id,
    label_name: labels.name,
    label_color: labels.color,
  })
    .from(taskLabels)
    .innerJoin(labels, eq(taskLabels.label_id, labels.id))
    .where(inArray(taskLabels.task_id, taskIds));

  const result = new Map<string, { id: string; name: string; color: string }[]>();
  for (const row of rows) {
    if (!result.has(row.task_id)) {
      result.set(row.task_id, []);
    }
    result.get(row.task_id)!.push({
      id: row.label_id,
      name: row.label_name,
      color: row.label_color,
    });
  }

  return result;
}

const createTaskSchema = z.object({
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  status: taskStatusSchema.nullable().optional(),
  priority: taskPrioritySchema.nullable().optional(),
  assignee_id: z.string().nullable().optional(),
  due_date: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'due_date must be a date').nullable().optional(),
  sort_order: z.number().nullable().optional(),
  source_message_id: z.string().nullable().optional(),
  parent_task_id: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.any()).nullable().optional(),
});

// `actorId`: the person assigning. A guest may assign only people who share
// a space with them; anyone else is refused like an unknown id
// (lib/people-visibility.ts).
async function validateAssignableAssigneeId(assigneeId: unknown, orgId: string, actorId: string): Promise<string | null | undefined> {
  if (assigneeId === undefined) return undefined;
  if (assigneeId === null || assigneeId === '') return null;
  if (typeof assigneeId !== 'string' || assigneeId.trim().length === 0) return null;
  const trimmed = assigneeId.trim();
  const resolved = await resolveAssignableAssigneeId(trimmed, orgId, { visibleTo: actorId });
  return resolved ? resolved.id : undefined;
}

// GET /api/projects/:id/tasks — list all tasks for a project
// (?without=description, ?ids=a,b: lib/task-list-query.ts)
async function listProjectTasks(c: any) {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');
    const query = parseTaskListQuery(c.req.query());
    if (!query) return c.json({ error: 'Invalid task ids', code: 'VALIDATION_ERROR' }, 400);

    // Verify project belongs to user's org
    const [project] = await db.select({
      id: projects.id,
      prefix: projects.prefix,
      name: projects.name,
    })
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          eq(projects.org_id, user.org_id),
          visibleProjectSql(user.id),
        )
      )
      .limit(1);

    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    // Fetch only top-level tasks (no subtasks)
    const creator = alias(users, 'creator');
    const waits = blockersByTask(user, (id) => sql`${id} IN (SELECT waiting.id FROM tasks waiting WHERE waiting.org_id = ${user.org_id} AND waiting.project_id = ${projectId})`);
    const result = await db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      ...(query.descriptions ? { description: tasks.description } : {}),
      status: tasks.status,
      priority: tasks.priority,
      assignee_id: tasks.assignee_id,
      created_by: tasks.created_by,
      due_date: tasks.due_date,
      start_date: tasks.start_date,
      estimation: tasks.estimation,
      recurrence: tasks.recurrence,
      sort_order: tasks.sort_order,
      project_id: tasks.project_id,
      source_message_id: tasks.source_message_id,
      parent_task_id: tasks.parent_task_id,
      is_deleted: tasks.is_deleted,
      created_at: tasks.created_at,
      updated_at: tasks.updated_at,
      sign_off: signOffMarkSql,
      assignee_name: users.name,
      assignee_avatar: avatarInRows(c),
      assignee_kind: users.kind,
      creator_name: creator.name,
      blockers: waits.blockers,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .leftJoin(creator, eq(tasks.created_by, creator.id))
      .leftJoin(waits, eq(waits.task_id, tasks.id))
      .where(
        and(
          eq(tasks.project_id, projectId),
          eq(tasks.is_deleted, false),
          eq(tasks.is_template, false),
          isNull(tasks.parent_task_id),
          visibleTaskCondition(user.id),
          taskListIdsSql(query.ids, user.id, user.org_id),
        )
      )
      // Tasks from before each had a place share one sort_order: those stay in the order they were made in.
      .orderBy(tasks.sort_order, tasks.number);

    // Fetch labels alongside co-assignees, then subtask counts alongside avatar addresses (at most 2 reads in flight).
    const taskIds = result.map((t) => t.id);
    if (taskIds.length === 0) {
      return c.json([]);
    }
    const [labelsMap, additionalMap] = await Promise.all([
      getLabelsForTasks(taskIds),
      additionalAssigneesByTask(taskIds, {
        orgId: user.org_id,
        userId: user.id,
        projectIds: [projectId],
        context: c,
        hydrateAvatars: false,
      }),
    ]);

    const [subtaskCounts, hydratedResult] = await Promise.all([
      db.select({
        parent_task_id: tasks.parent_task_id,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(*) filter (where ${tasks.status} = 'done')::int`,
      })
        .from(tasks)
        .where(
          and(
            inArray(tasks.parent_task_id, taskIds),
            eq(tasks.org_id, user.org_id),
            eq(tasks.is_deleted, false),
            visibleTaskSql(user.id),
          )
        )
        .groupBy(tasks.parent_task_id),
      hydrateTaskListAvatars(c, result, additionalMap),
    ]);

    const subtaskCountMap = new Map(
      subtaskCounts.map((s) => [s.parent_task_id, { total: s.total, done: s.done }]),
    );

    const tasksWithExtras = hydratedResult.map((t) => ({
      ...t,
      additional_assignees: additionalMap.get(t.id) ?? [],
      labels: labelsMap.get(t.id) ?? [],
      blockers: t.blockers ?? [],
      project_prefix: project.prefix,
      project_name: project.name,
      subtask_count: subtaskCountMap.get(t.id)?.total ?? 0,
      subtask_done_count: subtaskCountMap.get(t.id)?.done ?? 0,
    }));

    return c.json(tasksWithExtras);
  } catch (err) {
    console.error('Failed to fetch project tasks:');
    return c.json({ error: 'Failed to fetch tasks', code: 'INTERNAL_ERROR' }, 500);
  }
}

// POST /api/projects/:id/tasks — create task in project
projectRoutes.post('/:id/tasks', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');
    const body = await c.req.json();
    const parsed = createTaskSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    // Verify project belongs to user's org
    const [project] = await db.select()
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          eq(projects.org_id, user.org_id),
          visibleProjectSql(user.id),
        )
      )
      .limit(1);

    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    const refusal = await taskAddRefusal(user.org_id, user.id, projectId);
    if (refusal) return c.json(refusal, 403);

    const assigneeId = await validateAssignableAssigneeId(parsed.data.assignee_id, user.org_id, user.id);
    if (parsed.data.assignee_id !== undefined && assigneeId === undefined) {
      const refusal = await assigneeRefusal(parsed.data.assignee_id, user.org_id, { visibleTo: user.id });
      return c.json(refusal.body, refusal.status);
    }

    if (parsed.data.source_message_id && !await loadMessageForMember(parsed.data.source_message_id, user.id, user.org_id)) {
      return c.json({ error: 'source_message_id must reference a visible message', code: 'VALIDATION_ERROR' }, 400);
    }

    // A subtask's parent is a live task of this workspace that they may see
    // (lib/task-visibility.ts). A missing task, another
    // workspace's task and a hidden one all answer like an unknown task.
    const parentTaskId = normalizeTaskParentId(parsed.data.parent_task_id);
    if (parentTaskId) {
      const refusal = await taskLinkRefusal(parentTaskId, user.org_id, user.id);
      if (refusal) return c.json(refusal.body, refusal.status);
    }

    const initialAssignmentRevisionId = assigneeId ? globalThis.crypto.randomUUID() : null;
    const rawMetadata = stripReservedAssignmentRevisionKey(parsed.data.metadata ?? undefined);
    const createMetadata = initialAssignmentRevisionId
      ? withTaskAssignmentRevision(rawMetadata, initialAssignmentRevisionId)
      : rawMetadata;

    const requestKey = nativeCreateKey(c.req.header('Idempotency-Key'));
    const { value: task, replayed } = await nativeCreate({
      orgId: user.org_id, userId: user.id, operation: `task:${projectId}`,
      key: requestKey, payload: parsed.data,
      replay: async (tx, id) => (await tx.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.org_id, user.org_id), eq(tasks.project_id, projectId), eq(tasks.created_by, user.id), eq(tasks.is_deleted, false))).limit(1))[0],
      create: async (tx) => {
      if (parentTaskId) {
        await holdAndValidateTaskParentForCreate(tx, {
          orgId: user.org_id,
          userId: user.id,
          parentTaskId,
          assigneeId,
        });
      }
      const taskNumber = await reserveNextTaskNumber({
        projectId,
        orgId: user.org_id,
        executor: tx,
      });

      const [task] = await tx.insert(tasks).values({
        org_id: user.org_id,
        project_id: projectId,
        number: taskNumber,
        title: parsed.data.title,
        description: parsed.data.description || undefined,
        status: (parsed.data.status || 'backlog') as any,
        priority: (parsed.data.priority || 'p2') as any,
        assignee_id: assigneeId ?? undefined,
        created_by: user.id,
        due_date: parsed.data.due_date ? new Date(parsed.data.due_date) : undefined,
        sort_order: parsed.data.sort_order ?? newTaskPlaceSql(user.org_id, projectId),
        source_message_id: parsed.data.source_message_id || undefined,
        parent_task_id: parentTaskId ?? undefined,
        metadata: createMetadata ?? undefined,
      }).returning();

      // Create activity log entry
      await tx.insert(taskActivity).values({
        org_id: user.org_id,
        task_id: task!.id,
        user_id: user.id,
        action: 'created',
      });

      // A person tagged in the new task's description is told without a separate action.
      if (typeof task!.description === 'string') {
        await enqueueSavedNativeMentionPublication(tx, { orgId: user.org_id, userId: user.id },
          { kind: 'task', id: task!.id }, task!.description, { previous: null });
      }
      await startTaskRules(tx, { orgId: user.org_id, actorUserId: user.id, changes: newTaskChanges([task!]) });

        return task!;
    } });
    if (replayed) {
      const replayedTask = await withoutHiddenParent(task, user.org_id, user.id);
      const replayedNotice = await taskDispatchNotice(readTaskDispatchNotice(task.metadata), {
        orgId: user.org_id, assignedBy: user.id, assigneeUserId: task.assignee_id, replay: true,
      });
      return c.json({
        ...replayedTask,
        project_prefix: project.prefix,
        project_name: project.name,
        ...(replayedNotice ? { agent_dispatch_notice: replayedNotice } : {}),
      }, 201);
    }
    const taskNumber = task.number;

    // Members reload task content through the audience-checked reads.
    emitOrgTaskEvent(user.org_id, 'task:created', { id: task.id, project_id: task.project_id });

    // Notify assignee if different from creator
    if (task!.assignee_id && task!.assignee_id !== user.id) {
      try {
        const [creatorUser] = await db.select({ name: users.name }).from(users).where(eq(users.id, user.id)).limit(1);
        const taskId_str = `${project!.prefix}-${taskNumber}`;
        const notification = await createNotificationIfAllowed({
          org_id: user.org_id,
          user_id: task!.assignee_id,
          type: 'task_assigned',
          title: `${await noticeSenderName(user.org_id, { id: user.id, name: creatorUser?.name }, task!.assignee_id)} assigned you ${taskId_str}`,
          body: task!.title,
          link: `/tasks?task=${taskId_str}`,
          metadata: { task_id: task!.id },
        }, { channel: 'tasks' });
        if (notification) {
          emitToUser(notification.org_id, task!.assignee_id, 'notification:new', notification);
        }
      } catch {}
    }

    // The primary web task-creation flow uses this project-scoped route.
    // Keep agent-employee handoff behavior and non-breaking dispatch notices
    // aligned with POST /api/tasks so callers learn when an agent assignment
    // was saved without queuing work.
    let agentDispatchNotice: TaskDispatchNotice | null = null;
    if (task!.assignee_id) {
      const agentDispatch = await dispatchAgentEmployeeTask({
        taskId: task!.id,
        orgId: user.org_id,
        assigneeUserId: task!.assignee_id,
        assignedBy: user.id,
        ...(initialAssignmentRevisionId
          ? { assignmentRevisionId: initialAssignmentRevisionId, persistedRevision: true }
          : {}),
      });
      agentDispatchNotice = await taskDispatchNotice(agentDispatch, { orgId: user.org_id, assignedBy: user.id, assigneeUserId: task!.assignee_id });
    }

    // Enqueue duplicate detection job
    try {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'duplicate-detect', {
        taskId: task!.id,
        title: task!.title,
        projectId,
        orgId: user.org_id,
      });
    } catch (err) {
      console.error('Failed to enqueue duplicate-detect:');
    }

    if (requestKey && agentDispatchNotice && task.assignee_id && initialAssignmentRevisionId) {
      try {
        await persistTaskDispatchNoticeIfCurrent({
          taskId: task.id,
          orgId: user.org_id,
          expectedAssigneeUserId: task.assignee_id,
          expectedAssignmentRevisionId: initialAssignmentRevisionId,
          notice: agentDispatchNotice,
        });
      } catch {
        console.error('Failed to persist agent dispatch notice on project task creation.');
      }
    }

    return c.json({
      ...withoutTaskAssignmentMetadata(task),
      project_prefix: project.prefix,
      project_name: project.name,
      ...(agentDispatchNotice ? { agent_dispatch_notice: agentDispatchNotice } : {}),
    }, 201);
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to create task:');
    return c.json({ error: 'Failed to create task', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Helper: verify a project belongs to the caller's org. Returns project row
// or null. Keeps each handler short.
async function verifyProjectForOrg(projectId: string, orgId: string, userId: string) {
  const [row] = await db.select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId), visibleProjectSql(userId)))
    .limit(1);
  return row ?? null;
}

// GET /api/projects/:id/resolved-config — the merged config used by UI
projectRoutes.get('/:id/resolved-config', async (c) => {
  try {
    const user = c.get('user');
    const projectId = c.req.param('id');
    const project = await verifyProjectForOrg(projectId, user.org_id, user.id);
    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }

    const resolved = await getProjectResolvedConfig(projectId);
    return c.json(resolved);
  } catch (err) {
    console.error('Failed to fetch resolved config:');
    return c.json({ error: 'Failed to fetch resolved config', code: 'INTERNAL_ERROR' }, 500);
  }
});
