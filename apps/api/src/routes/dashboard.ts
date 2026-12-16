import {visibleCaptureActionSql} from '../lib/agent-action-visibility.js';
import { Hono } from 'hono';
import { eq, and, desc, sql, lt, gte, inArray, count } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { db } from '../lib/db.js';
import { roomReadMarker } from '../lib/room-read-marker.js';
import { documentTextParamsForViewer } from '../lib/document-draft-params.js';
import { withActionReceipts } from '../lib/agent-action-receipts.js';
import { withApprovalReviewFacts } from '../lib/approval-review-facts.js';
import { tasks, taskAssignees, projects, users, orgMembers, spaces, spaceMembers, messages, taskActivity, notifications, events, standups, peopleExpertise, peopleInteractions, peoplePatterns, agentActions, agentEmployees, wikiPages } from '@deft/db/schema';
import { generateDailyStandup, standupReadableBy } from '../lib/standup-automation.js';
import { actionContentVisibleSql, redactActionContent, visibleModuleActionSql } from '../lib/module-action-visibility.js';
import { viewerReviewAuthority } from '../lib/agent-approval-resolver.js';
import {readEmailCalendarOccurrences} from '../lib/email-calendar-projection.js';
import { messagePreviewTexts } from '../lib/message-preview-text.js';
import { liveHumanCalendarEventCondition } from '../lib/calendar-event-visibility.js';
import { calendarDayInZone, dueDaySql, eventOnDaysSql, getDayBoundaries, overdueSql, resolveViewerTimezone } from '../lib/task-dates.js';
import { visibleTaskCondition, visibleTaskSql } from '../lib/task-visibility.js';
import { visibleProjectSql } from '../lib/project-visibility.js';
import { nativeNotificationAccessSql } from '../lib/native-mention-visibility.js';
import { visibleLiveMemberForOrg } from '../lib/member-visibility.js';
import { peopleViewer, personVisibleSql } from '../lib/people-visibility.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';

/** Full workspace members; guests and unresolved roles are excluded from org-wide standups. */
function isWorkspaceMember(role: string | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

/** How much of a chat's last message the Unread card shows. */
const UNREAD_PREVIEW_LENGTH = 80;

/**
 * How many of Home's reads run at once. The ordinary pool holds four connections: of those, one may be held by a
 * listener that stays open and one is left for other callers.
 */
const HOME_READ_CONCURRENCY = 2;

/** How many chats the Unread card shows. */
const UNREAD_SHOWN = 8;

/** The newest last message first; chats of one time keep the order they came in. */
function byLastMessage(a: { last_message_at: Date | null }, b: { last_message_at: Date | null }): number {
  return (b.last_message_at?.getTime() ?? 0) - (a.last_message_at?.getTime() ?? 0);
}

/**
 * Runs independent reads, at most `limit` at a time, and gives each result under its read's name. After one fails no
 * further read starts; those already running finish, and then the first failure is thrown.
 */
async function readTogether<T extends Record<string, () => Promise<unknown>>>(
  limit: number, reads: T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const queue = Object.entries<() => Promise<unknown>>(reads);
  const results: Record<string, unknown> = {};
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (failures.length === 0 && next < queue.length) {
      const [name, read] = queue[next++]!;
      try {
        results[name] = await read();
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  if (failures.length > 0) throw failures[0];
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

export const dashboardRoutes = new Hono();

// GET /api/dashboard — all dashboard data in one call
dashboardRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const now = new Date();
    // Day buckets are calendar-day questions in the *viewer's* timezone, not
    // the server's. Resolve ?tz= (validated) → profile tz → org tz → UTC.
    const viewerTz = await resolveViewerTimezone({
      requestedTz: c.req.query('tz'),
      userId: user.id,
      orgId: user.org_id,
    });
    const { start: todayStart, end: todayEnd } = getDayBoundaries(viewerTz, 0, now);
    // A due date is a calendar date (the stored value's date part), compared
    // with the viewer's calendar days, as the task table does (routes/tasks.ts):
    // this week is today through the next 7 days; this list leaves today out.
    const today = calendarDayInZone(viewerTz, 0, now);
    const tomorrow = calendarDayInZone(viewerTz, 1, now);
    const weekLastDay = calendarDayInZone(viewerTz, 7, now);

    // Independent reads, run together. Each gives the same rows whatever order they finish in.
    const {
      dueToday, dueThisWeek, overdue, inProgress, myWork, unread,
      activity, projectStats, notifCount, recentAgentActivity, recentDecisions, standup, calendarEvents,
    } = await readTogether(HOME_READ_CONCURRENCY, {
      // 1. Tasks due today (assigned to me)
      dueToday: () => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
        project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.assignee_id, user.id),
          eq(tasks.is_deleted, false),
          eq(tasks.org_id, user.org_id),
          eq(projects.is_deleted, false),
          eq(projects.is_archived, false),
          sql`${dueDaySql} = ${today}::date`,
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        ))
        .orderBy(tasks.priority),
      // 2. Tasks due this week (assigned to me, excluding today)
      dueThisWeek: () => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
        project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.assignee_id, user.id),
          eq(tasks.is_deleted, false),
          eq(tasks.org_id, user.org_id),
          eq(projects.is_deleted, false),
          eq(projects.is_archived, false),
          sql`${dueDaySql} between ${tomorrow}::date and ${weekLastDay}::date`,
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        ))
        .orderBy(tasks.due_date, tasks.priority),
      // 3. Overdue tasks (assigned to me)
      overdue: () => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
        project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.assignee_id, user.id),
          eq(tasks.is_deleted, false),
          eq(tasks.org_id, user.org_id),
          eq(projects.is_deleted, false),
          eq(projects.is_archived, false),
          overdueSql(today),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        ))
        .orderBy(tasks.priority),
      // 4. In-progress tasks (assigned to me)
      inProgress: () => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
        updated_at: tasks.updated_at,
        project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.assignee_id, user.id),
          eq(tasks.status, 'in_progress'),
          eq(tasks.is_deleted, false),
          eq(tasks.org_id, user.org_id),
          eq(projects.is_deleted, false),
          eq(projects.is_archived, false),
        ))
        .orderBy(tasks.priority),
      // 4b. My Work — all non-terminal tasks where caller is the primary
      //     assignee OR listed as an additional assignee (Phase 0.3). This is
      //     the source-of-truth aggregation for the dashboard kanban.
      myWork: () => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
        updated_at: tasks.updated_at, assignee_id: tasks.assignee_id,
        project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.org_id, user.org_id),
          eq(tasks.is_deleted, false),
          eq(projects.is_deleted, false),
          eq(projects.is_archived, false),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
        ))
        .orderBy(tasks.priority, tasks.due_date),
      unread: async () => {
        // 5. Spaces with unread — get user's spaces and last_read info
        const userSpaces = await db.select({
          space_id: spaceMembers.space_id,
          last_read_at: spaceMembers.last_read_at,
          space_name: spaces.name,
          space_type: spaces.type,
        })
          .from(spaceMembers)
          .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
          .where(and(
            eq(spaceMembers.user_id, user.id),
            eq(spaces.org_id, user.org_id),
            eq(spaces.is_archived, false),
          ));

        // One statement for the chats with unread ones: each one's count, its last message, and whether another of
        // its messages has that same time. A chat with nothing unread has no row. The chats' ids go as one value, so
        // the statement is the same at any number of chats.
        const topLevel = and(eq(messages.is_deleted, false), sql`${messages.parent_id} IS NULL`);
        const unreadToMe = sql`${messages.created_at} > ${roomReadMarker(user.id)} and ${messages.user_id} != ${user.id}`;
        const counted = db.$with('counted').as(db.select({
          space_id: messages.space_id,
          count: sql<number>`(count(*) filter (where ${unreadToMe}))::int`.as('unread_count'),
          last_at: sql`max(${messages.created_at})`.as('last_at'),
        })
          .from(messages)
          .where(and(
            sql`${messages.space_id} = any(${sql.param(userSpaces.map((s) => s.space_id))}::text[])`,
            topLevel,
          ))
          .groupBy(messages.space_id));
        const latest = db.select({
          content: messages.content,
          user_name: users.name,
          created_at: messages.created_at,
          tied: sql<boolean>`count(*) over () > 1`.as('tied'),
        })
          .from(messages)
          .innerJoin(users, eq(messages.user_id, users.id))
          .where(and(eq(messages.space_id, counted.space_id), eq(messages.created_at, counted.last_at), topLevel))
          .limit(1)
          .as('latest');
        const found = userSpaces.length > 0
          ? await db.with(counted)
              .select({
                space_id: counted.space_id,
                count: counted.count,
                content: latest.content,
                user_name: latest.user_name,
                created_at: latest.created_at,
                tied: latest.tied,
              })
              .from(counted)
              .innerJoinLateral(latest, sql`true`)
              .where(sql`${counted.count} > 0`)
          : [];
        const foundOf = new Map(found.map((row) => [row.space_id, row]));
        // In the order of the person's chats, which is what equal times keep after the sorts below.
        const unreadSpaces = userSpaces.flatMap((s) => {
          const last = foundOf.get(s.space_id);
          if (!last) return [];
          return [{
            space_id: s.space_id,
            space_name: s.space_name,
            space_type: s.space_type,
            unread_count: last.count,
            last_message: last.content as string | null,
            last_message_by: last.user_name || null,
            last_message_at: last.created_at as Date | null,
          }];
        });

        // Between two messages of one time no rule says which is read: it follows from how the database looks for
        // them. So a chat the card shows whose last message shares its time is asked again as it always was, by a
        // select of its own with its id given; `union all` makes those one statement, never of more selects than the card shows.
        const askAgain = [...unreadSpaces].sort(byLastMessage).slice(0, UNREAD_SHOWN)
          .filter((space) => foundOf.get(space.space_id)!.tied);
        if (askAgain.length > 0) {
          const lastMessageOf = (spaceId: string) => db.select({
            space_id: messages.space_id,
            content: messages.content,
            user_name: users.name,
            created_at: messages.created_at,
          })
            .from(messages)
            .innerJoin(users, eq(messages.user_id, users.id))
            .where(and(
              eq(messages.space_id, spaceId),
              eq(messages.is_deleted, false),
              sql`${messages.parent_id} IS NULL`,
            ))
            .orderBy(desc(messages.created_at))
            .limit(1);
          // Drizzle types `unionAll` for selects written out one by one; this is the same function over a list.
          const together = unionAll as unknown as (
            ...selects: Array<ReturnType<typeof lastMessageOf>>
          ) => ReturnType<typeof lastMessageOf>;
          const selects = askAgain.map((space) => lastMessageOf(space.space_id));
          const rows = await (selects.length > 1 ? together(...selects) : selects[0]!);
          for (const row of rows) {
            const space = askAgain.find((one) => one.space_id === row.space_id)!;
            space.last_message = row.content;
            space.last_message_by = row.user_name || null;
            space.last_message_at = row.created_at;
          }
        }
        // The card previews each last message as plain text, the same text a push
        // alert carries (lib/message-preview-text.ts): the whole message is read
        // first (HTML once, Markdown marks out, each mention named as this reader
        // may be told, or its kind, as in the Inbox), then cut on whole characters,
        // with "…" only when cut. A cut never lands in markup, so the card shows the
        // text as it is.
        const unreadPreviews = await messagePreviewTexts(
          { orgId: user.org_id, userId: user.id }, unreadSpaces.map((space) => space.last_message), UNREAD_PREVIEW_LENGTH,
        );
        unreadSpaces.forEach((space, at) => { space.last_message = unreadPreviews[at] || null; });
        unreadSpaces.sort(byLastMessage);

        // In a direct message the card draws the other one, so it is told what that is: an agent or a person.
        const directIds = unreadSpaces.filter((space) => space.space_type === 'dm').map((space) => space.space_id);
        const others = directIds.length > 0
          ? await db.select({ space_id: spaceMembers.space_id, kind: users.kind })
              .from(spaceMembers)
              .innerJoin(users, eq(spaceMembers.user_id, users.id))
              .where(and(inArray(spaceMembers.space_id, directIds), sql`${spaceMembers.user_id} != ${user.id}`))
          : [];
        const directKind = new Map(others.map((other) => [other.space_id, other.kind]));
        return { unreadSpaces, directKind };
      },
      activity: async () => {
        // 6. Recent activity (last 15 items relevant to me)
        const recentActivity = await db.select({
          id: taskActivity.id,
          action: taskActivity.action,
          field: taskActivity.field,
          old_value: taskActivity.old_value,
          new_value: taskActivity.new_value,
          created_at: taskActivity.created_at,
          user_name: users.name,
          user_kind: users.kind,
          task_id: taskActivity.task_id,
        })
          .from(taskActivity)
          .leftJoin(users, eq(taskActivity.user_id, users.id))
          .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(
            eq(tasks.org_id, user.org_id),
            eq(tasks.is_deleted, false),
            eq(projects.is_deleted, false),
            eq(projects.is_archived, false),
            visibleTaskCondition(user.id),
          ))
          .orderBy(desc(taskActivity.created_at))
          .limit(15);

        // Add task info to activity
        const actTaskIds = [...new Set(recentActivity.map(a => a.task_id))];
        const actTasks = actTaskIds.length > 0
          ? await db.select({
              id: tasks.id, number: tasks.number, title: tasks.title,
              project_prefix: projects.prefix,
            })
              .from(tasks)
              .innerJoin(projects, eq(tasks.project_id, projects.id))
              .where(and(
                inArray(tasks.id, actTaskIds),
                eq(projects.is_deleted, false),
                eq(projects.is_archived, false),
              ))
          : [];
        const taskMap = new Map(actTasks.map(t => [t.id, t]));

        return recentActivity.map(a => ({
          ...a,
          task_number: taskMap.get(a.task_id)?.number,
          task_title: taskMap.get(a.task_id)?.title,
          task_prefix: taskMap.get(a.task_id)?.project_prefix,
        }));
      },
      projectStats: async () => {
        // 7. My projects with stats. A guest is not shown a project's task
        // counter: it counts tasks hidden from them too (lib/task-visibility.ts).
        const guestViewer = (await peopleViewer(user.org_id, user.id)).guest;
        const myProjects = await db.select({
          id: projects.id,
          name: projects.name,
          prefix: projects.prefix,
          color: projects.color,
          icon: projects.icon,
          task_counter: guestViewer ? sql<number | null>`NULL::int` : projects.task_counter,
        })
          .from(projects)
          .where(and(
            eq(projects.org_id, user.org_id),
            eq(projects.is_archived, false),
            eq(projects.is_deleted, false),
            // A guest sees only connected projects (lib/project-visibility.ts).
            visibleProjectSql(user.id),
          ));

        // One statement for all of them. Total and done count the tasks this person may see; mine counts their own.
        const counts = myProjects.length > 0
          ? await db.select({
              project_id: tasks.project_id,
              total: sql<number>`(count(*) filter (where ${visibleTaskSql(user.id)}))::int`,
              done: sql<number>`(count(*) filter (where ${tasks.status} = 'done' and ${visibleTaskSql(user.id)}))::int`,
              mine: sql<number>`(count(*) filter (where ${tasks.assignee_id} = ${user.id}))::int`,
            })
              .from(tasks)
              .where(and(inArray(tasks.project_id, myProjects.map((p) => p.id)), eq(tasks.is_deleted, false)))
              .groupBy(tasks.project_id)
          : [];
        const countsOf = new Map(counts.map((row) => [row.project_id, row]));
        return myProjects.map((p) => ({
          ...p,
          total_tasks: countsOf.get(p.id)?.total || 0,
          done_tasks: countsOf.get(p.id)?.done || 0,
          my_tasks: countsOf.get(p.id)?.mine || 0,
        }));
      },
      // 8. Unread notification count
      // Count only notifications whose current source the reader can still see,
      // by the notification list's own rule (lib/native-mention-visibility.ts):
      // a guest's count leaves out notices of tasks hidden from them, and
      // nobody's counts a notice of a chat, message, wiki page or drive they can
      // no longer read.
      notifCount: () => db.select({ count: sql<number>`count(*)::int` })
        .from(notifications)
        .where(and(eq(notifications.org_id, user.org_id), eq(notifications.user_id, user.id), eq(notifications.is_read, false),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`))),
      // 8b. Recent/pending agent activity for the cockpit surface. This keeps
      // the dashboard useful even when the frontend only renders a subset.
      recentAgentActivity: async () => {
        const rows = await db.select({
          id: agentActions.id,
          action: agentActions.action,
          source: agentActions.source,
          approval_tier: agentActions.approval_tier,
          approval_status: agentActions.approval_status,
          created_at: agentActions.created_at,
          executed_at: agentActions.executed_at,
          error: agentActions.error,
          source_space_id: sql<string | null>`COALESCE(${agentActions.params}->>'source_space_id',${agentActions.params}->>'origin_space_id',${agentActions.params}->>'space_id')`,
          source_message_id: sql<string | null>`${agentActions.params}->>'source_message_id'`,
          employee_name: agentEmployees.name,
          employee_slug: agentEmployees.slug,
          content_visible: actionContentVisibleSql(user.role, { userId: user.id, orgId: user.org_id }),
        })
          .from(agentActions)
          .leftJoin(agentEmployees, eq(agentActions.agent_employee_id, agentEmployees.id))
          .where(and(
            eq(agentActions.org_id, user.org_id),
            visibleCaptureActionSql(user),
            visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id }),
          ))
          .orderBy(desc(agentActions.created_at))
          .limit(12);
        const shown = await withViewerCanReview(user, await withApprovalReviewFacts(user, rows.map(redactActionContent)));
        return shown;
      },
      recentDecisions: () => db.select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        summary: wikiPages.summary,
        updated_at: wikiPages.updated_at,
      })
        .from(wikiPages)
        .where(and(
          eq(wikiPages.org_id, user.org_id),
          eq(wikiPages.is_deleted, false),
          eq(wikiPages.type, 'decision'),
          visibleWikiPageCondition(user.id, user.org_id),
        ))
        .orderBy(desc(wikiPages.updated_at))
        .limit(5),
      // 9. Today's standup
      // The org standup is withheld from guests, matching POST /standup (S4-e).
      standup: async (): Promise<{ summary: string; date: string; generator?: string; model?: string | null } | null> => {
        if (!isWorkspaceMember(user.role)) return null;
        try {
          const [todayStandup] = await db
            .select({ summary: standups.summary, date: standups.date, raw_data: standups.raw_data, generated_by: standups.generated_by })
            .from(standups)
            .where(
              and(
                eq(standups.org_id, user.org_id),
                gte(standups.date, todayStart),
                lt(standups.date, todayEnd),
              ),
            )
            .orderBy(desc(standups.created_at))
            .limit(1);

          if (todayStandup && standupReadableBy(todayStandup, user)) {
            const rawData = todayStandup.raw_data as Record<string, unknown> | null;
            return {
              summary: todayStandup.summary,
              date: todayStandup.date.toISOString(),
              generator: typeof rawData?.generator === 'string' ? rawData.generator : undefined,
              model: typeof rawData?.model === 'string' ? rawData.model : null,
            };
          }
        } catch {}
        return null;
      },
      // 10. Calendar events for today. Includes native events, imported ICS
      // feeds, and legacy Google calendar rows.
      calendarEvents: async () => {
        let calendarEvents: any[] = [];
        try {
          calendarEvents = await db.select({
            id: events.id, title: events.title, url: events.url,
            timestamp: events.timestamp, metadata: events.metadata,
          })
            .from(events)
            .where(and(
              liveHumanCalendarEventCondition(user.org_id, user.id),
              inArray(events.source, ['native', 'ics', 'google_calendar']),
              eq(events.event_type, 'calendar_event'),
              eventOnDaysSql({ start: todayStart, end: todayEnd, from: today, to: today }),
              sql`${events.metadata}->'email_invitation'->>'schema_version' IS DISTINCT FROM 'deft.email_calendar_event.v1'`,
            ))
            .orderBy(events.timestamp)
            .limit(10);
          const invitationOccurrences=await readEmailCalendarOccurrences(db,{org_id:user.org_id,owner_user_id:user.id,from:todayStart,to:todayEnd});
          calendarEvents=[...calendarEvents,...invitationOccurrences].sort((a,b)=>new Date(a.timestamp).getTime()-new Date(b.timestamp).getTime()).slice(0,10);
        } catch {}
        return calendarEvents;
      },
    });
    const { unreadSpaces, directKind } = unread;

    const pendingAgentActions = recentAgentActivity.filter((a) => a.viewer_can_review);
    // Rejection and expiry reasons share error; only executed approved actions can fail execution.
    const failedAgentActions = recentAgentActivity.filter((a) => a.approval_status === 'approved' && a.executed_at !== null && a.error);
    const attention = [
      ...overdue.slice(0, 5).map((task) => ({
        kind: 'overdue_task',
        severity: task.priority === 'p0' || task.priority === 'p1' ? 'critical' : 'warning',
        title: task.title,
        href: `/tasks?task=${task.project_prefix}-${task.number}`,
        task_id: task.id,
        project_name: task.project_name,
        due_date: task.due_date,
        at: task.due_date,
      })),
      ...pendingAgentActions.slice(0, 5).map((action) => ({
        kind: 'agent_approval',
        severity: action.approval_tier === 'full' ? 'critical' : 'warning',
        title: `${action.employee_name || 'Agent'} needs approval: ${action.action}`,
        href: '/inbox?tab=approvals',
        action_id: action.id,
        employee_slug: action.employee_slug,
        created_at: action.created_at,
        at: action.created_at,
      })),
      ...failedAgentActions.slice(0, 3).map((action) => ({
        kind: 'agent_error',
        severity: 'critical',
        title: `${action.employee_name || 'Agent'} action failed: ${action.action}`,
        ...(action.source === 'defty_capture' && action.source_space_id ? {href:`/chat?space=${encodeURIComponent(action.source_space_id)}${action.source_message_id?`&message=${encodeURIComponent(action.source_message_id)}`:''}`} : {}),
        action_id: action.id,
        employee_slug: action.employee_slug,
        error: action.error,
        at: action.executed_at ?? action.created_at,
      })),
      ...recentDecisions.slice(0, 3).map((decision) => ({
        kind: 'recent_decision',
        severity: 'info',
        title: decision.title,
        href: decision.slug ? `/knowledge?slug=${decision.slug}` : '/knowledge',
        wiki_page_id: decision.id,
        slug: decision.slug,
        updated_at: decision.updated_at,
        at: decision.updated_at,
      })),
    ];

    return c.json({
      greeting: getGreeting(),
      date: now.toISOString(),
      standup,
      due_today: dueToday,
      due_this_week: dueThisWeek,
      overdue,
      in_progress: inProgress,
      my_work: myWork,
      unread_spaces: unreadSpaces.slice(0, UNREAD_SHOWN).map((space) => ({ ...space, dm_kind: directKind.get(space.space_id) })),
      recent_activity: activity,
      projects: projectStats,
      unread_notifications: notifCount[0]?.count || 0,
      calendar_events: calendarEvents,
      agent_activity: recentAgentActivity,
      recent_decisions: recentDecisions,
      attention,
      github_activity: [],
    });
  } catch (err) {
    console.error('Dashboard error:');
    return c.json({ error: 'Failed to load dashboard', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/dashboard/standup — generate standup for current user's org immediately
dashboardRoutes.post('/standup', async (c) => {
  try {
    const user = c.get('user');
    // Guests (and callers without a resolved org role) may not generate the
    // org-wide standup; only full workspace members can trigger it.
    if (user.role !== 'owner' && user.role !== 'admin' && user.role !== 'member') {
      return c.json({ error: 'Only workspace members can generate the standup', code: 'FORBIDDEN' }, 403);
    }
    const result = await generateDailyStandup({
      orgId: user.org_id,
      requestedByUserId: user.id,
    });
    if (!result.standup) {
      return c.json({
        error: 'Standup generation is already in progress',
        code: 'AUTOMATION_IN_PROGRESS',
      }, 409);
    }
    // A standup stored without a workspace-members audience is handed only to
    // owners/admins and to the user recorded as its author.
    if (!standupReadableBy(result.standup, user)) {
      return c.json({ standup: null, already_existed: true });
    }
    const runRawData = result.standup.raw_data as Record<string, unknown> | null;
    return c.json({
      standup: {
        summary: result.standup.summary,
        date: result.standup.date.toISOString(),
        generator: runRawData?.generator ?? result.run?.generator ?? 'fallback',
        model: runRawData?.model ?? null,
      },
      already_existed: result.alreadyExisted,
    });
  } catch (err) {
    console.error('[standup] unexpected error:');
    return c.json({ error: 'Failed to generate standup', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/dashboard/my-insights — personal insights for the current user
dashboardRoutes.get('/my-insights', async (c) => {
  try {
    const user = c.get('user');
    const now = new Date();
    const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const fourWeeksAgo = new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000);

    // 1. Activity this week: messages sent
    const [msgCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(
        eq(messages.org_id, user.org_id),
        eq(messages.user_id, user.id),
        eq(messages.is_deleted, false),
        gte(messages.created_at, oneWeekAgo),
      ));
    const messagesSent = Number(msgCountRow?.count ?? 0);

    // 2. Tasks completed this week
    const [completedRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(taskActivity)
      .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
      .where(and(
        eq(tasks.org_id, user.org_id),
        eq(taskActivity.user_id, user.id),
        eq(taskActivity.action, 'status_changed'),
        sql`${taskActivity.new_value} = 'done'`,
        gte(taskActivity.created_at, oneWeekAgo),
      ));
    const tasksCompleted = Number(completedRow?.count ?? 0);

    // 3. Spaces active in this week — only unarchived spaces where the viewer is a current member
    const activeSpaces = await db
      .select({ space_name: spaces.name })
      .from(messages)
      .innerJoin(spaces, eq(messages.space_id, spaces.id))
      .innerJoin(spaceMembers, and(
        eq(spaceMembers.space_id, spaces.id),
        eq(spaceMembers.user_id, user.id),
      ))
      .where(and(
        eq(messages.org_id, user.org_id),
        eq(spaces.org_id, user.org_id),
        eq(spaces.is_archived, false),
        eq(messages.user_id, user.id),
        eq(messages.is_deleted, false),
        gte(messages.created_at, oneWeekAgo),
      ))
      .groupBy(spaces.name);

    // 4. Expertise areas
    const expertise = await db
      .select({
        topic: peopleExpertise.topic,
        score: peopleExpertise.expertise_score,
      })
      .from(peopleExpertise)
      .where(and(
        eq(peopleExpertise.org_id, user.org_id),
        eq(peopleExpertise.user_id, user.id),
      ))
      .orderBy(desc(peopleExpertise.expertise_score))
      .limit(10);

    // 5. Top collaborators — only active people the viewer may see (matches /api/members)
    const viewer = await peopleViewer(user.org_id, user.id);
    const otherUserId = sql<string>`CASE WHEN ${peopleInteractions.user_a_id} = ${user.id} THEN ${peopleInteractions.user_b_id} ELSE ${peopleInteractions.user_a_id} END`;
    const interactions = await db
      .select({
        name: users.name,
        score: peopleInteractions.recency_weighted_score,
        interaction_count: peopleInteractions.interaction_count,
      })
      .from(peopleInteractions)
      .innerJoin(users, sql`${users.id} = ${otherUserId}`)
      .innerJoin(orgMembers, and(
        eq(orgMembers.org_id, user.org_id),
        eq(orgMembers.user_id, users.id),
        eq(orgMembers.is_active, true),
      ))
      .where(and(
        eq(peopleInteractions.org_id, user.org_id),
        sql`(${peopleInteractions.user_a_id} = ${user.id} OR ${peopleInteractions.user_b_id} = ${user.id})`,
        visibleLiveMemberForOrg(orgMembers.org_id),
        personVisibleSql(viewer, users.id),
      ))
      .orderBy(desc(peopleInteractions.recency_weighted_score))
      .limit(5);

    const collaborators: Array<{ name: string; score: number; interactions: number }> = interactions.map((i) => ({
      name: i.name,
      score: i.score,
      interactions: Number(i.interaction_count),
    }));

    // 6. Work patterns
    const patterns = await db
      .select({
        pattern_type: peoplePatterns.pattern_type,
        pattern_data: peoplePatterns.pattern_data,
      })
      .from(peoplePatterns)
      .where(and(
        eq(peoplePatterns.org_id, user.org_id),
        eq(peoplePatterns.user_id, user.id),
      ));

    // 7. Pace — tasks completed per week for last 4 weeks
    const pace: Array<{ week: string; completed: number }> = [];
    for (let i = 3; i >= 0; i--) {
      const weekStart = new Date(now);
      weekStart.setDate(weekStart.getDate() - (i + 1) * 7);
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = new Date(weekStart);
      weekEnd.setDate(weekEnd.getDate() + 7);

      const [weekRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(taskActivity)
        .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
        .where(and(
          eq(tasks.org_id, user.org_id),
          eq(taskActivity.user_id, user.id),
          eq(taskActivity.action, 'status_changed'),
          sql`${taskActivity.new_value} = 'done'`,
          gte(taskActivity.created_at, weekStart),
          lt(taskActivity.created_at, weekEnd),
        ));

      pace.push({
        week: weekStart.toISOString().split('T')[0]!,
        completed: Number(weekRow?.count ?? 0),
      });
    }

    return c.json({
      activity: {
        messages_sent: messagesSent,
        tasks_completed: tasksCompleted,
        spaces_active: activeSpaces.map((s) => s.space_name),
      },
      expertise: expertise.map((e) => ({ topic: e.topic, score: e.score })),
      top_collaborators: collaborators,
      work_patterns: patterns.map((p) => ({
        type: p.pattern_type,
        data: p.pattern_data,
      })),
      pace,
    });
  } catch (err) {
    console.error('My insights error:');
    return c.json({ error: 'Failed to load insights', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Agent activity feed — recent auto-executed and approved actions
dashboardRoutes.get('/agent-activity', async (c) => {
  const user = c.get('user');

  const activityRows = await db
    .select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      source: agentActions.source,
      params: agentActions.params,
      result: agentActions.result,
      approval_status: agentActions.approval_status,
      approval_tier: agentActions.approval_tier,
      executed_at: agentActions.executed_at,
      created_at: agentActions.created_at,
      error: agentActions.error,
      agent_employee_id: agentActions.agent_employee_id,
      content_visible: actionContentVisibleSql(user.role, { userId: user.id, orgId: user.org_id }),
    })
    .from(agentActions)
    .where(
      and(
        eq(agentActions.org_id, user.org_id),
        inArray(agentActions.approval_status, ['approved', 'pending']),
        visibleCaptureActionSql(user),
        visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id }),
      ),
    )
    .orderBy(desc(agentActions.created_at))
    .limit(20);
  // M7 fix round 3: a document draft's text only for the person who asked.
  const recentActions = activityRows.map((row) => {
    const { user_id: _requester, ...shown } = documentTextParamsForViewer(row, user.id);
    return shown;
  });

  const shownActions = await withApprovalReviewFacts(user, recentActions.map(redactActionContent));
  return c.json(await withActionReceipts(user, await withViewerCanReview(user, shownActions)));
});

/**
 * Marks each feed row with whether the viewer can review it in the Inbox: a
 * pending approval the approve or reject route would accept from the viewer.
 */
async function withViewerCanReview<T extends { id: string; approval_status: string; approval_tier: string }>(
  user: { id: string; org_id: string; role?: string },
  rows: T[],
): Promise<Array<T & { viewer_can_review: boolean }>> {
  const awaiting = (row: T) => row.approval_status === 'pending' && row.approval_tier !== 'auto';
  const authority = await viewerReviewAuthority(user, rows.filter(awaiting).map((row) => row.id));
  return rows.map((row) => {
    const flags = authority.get(row.id);
    // A flag that is absent leaves its control in place, as on the Inbox card.
    const canReview = awaiting(row) && (!flags || flags.viewer_can_approve !== false || flags.viewer_can_reject);
    return { ...row, viewer_can_review: canReview };
  });
}

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}
