// GET /api/dashboard as it was before its reads were batched (commit 85688a3d3), so speed-dashboard-db.test.ts can
// compare the two answers on the same rows. Not a test of its own. The handler and its helpers are word for word.
// Its task lists follow the present rule: tasks shared with the person count, templates do not, a row says whether it
// is a subtask, and equal rows have an order. Three more things are not the route's own: the calendar invitation read
// (the route imports it; here a stand-in does), the order of the projects, and that the agent activity hands on who may read its content. The route as it was gave the
// projects no order; it is given the present one, so that the bytes still agree. Without the answers handed on, the
// facts would ask that rule in statements of their own, which the route as it was did not send.
import {visibleCaptureActionSql} from '../src/lib/agent-action-visibility.js';
import { Hono } from 'hono';
import { eq, and, desc, sql, lt, gte, lte, inArray, count } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { roomReadMarker } from '../src/lib/room-read-marker.js';
import { documentTextParamsForViewer } from '../src/lib/document-draft-params.js';
import { withActionReceipts } from '../src/lib/agent-action-receipts.js';
import { withApprovalReviewFacts } from '../src/lib/approval-review-facts.js';
import { tasks, taskAssignees, projects, users, orgMembers, spaces, spaceMembers, messages, taskActivity, notifications, events, standups, peopleExpertise, peopleInteractions, peoplePatterns, agentActions, agentEmployees, wikiPages } from '@deft/db/schema';
import { generateDailyStandup, standupReadableBy } from '../src/lib/standup-automation.js';
import { listWithContent } from '../src/lib/action-content.js';
import { redactActionContent, visibleModuleActionSql } from '../src/lib/module-action-visibility.js';
import { viewerReviewAuthority } from '../src/lib/agent-approval-resolver.js';
import { messagePreviewTexts } from '../src/lib/message-preview-text.js';
import { liveHumanCalendarEventCondition } from '../src/lib/calendar-event-visibility.js';
import { calendarDayInZone, dueDaySql, eventOnDaysSql, getDayBoundaries, overdueSql, resolveViewerTimezone } from '../src/lib/task-dates.js';
import { visibleTaskCondition, visibleTaskSql } from '../src/lib/task-visibility.js';
import { visibleProjectSql } from '../src/lib/project-visibility.js';
import { nativeNotificationAccessSql } from '../src/lib/native-mention-visibility.js';
import { visibleLiveMemberForOrg } from '../src/lib/member-visibility.js';
import { peopleViewer, personVisibleSql } from '../src/lib/people-visibility.js';
import { visibleWikiPageCondition } from '../src/lib/wiki-visibility.js';

/**
 * Stands in for the route's calendar invitation read, which a test may not import: the check of what core may import
 * allows that path only where it is already recorded. Assumption, asserted by speed-dashboard-db.test.ts: no event of
 * the fixture is an invitation (metadata.email_invitation.schema_version). For none, the real read is this one
 * statement and answers an empty list. With invitation rows the comparison would not hold, and it is not tried.
 */
async function readEmailCalendarOccurrences(database: typeof db, input: { org_id: string; owner_user_id: string; from: Date; to: Date }): Promise<any[]> {
  await database.select({ id: events.id, title: events.title, body: events.body, url: events.url, event_type: events.event_type, timestamp: events.timestamp, metadata: events.metadata, source: events.source }).from(events)
    .where(and(eq(events.org_id, input.org_id), eq(events.user_id, input.owner_user_id), eq(events.source, 'native'), eq(events.event_type, 'calendar_event'),
      sql`${events.metadata}->'email_invitation'->>'schema_version' = 'deft.email_calendar_event.v1'`, lte(events.timestamp, input.to))).limit(513);
  return [];
}

/** Full workspace members; guests and unresolved roles are excluded from org-wide standups. */
function isWorkspaceMember(role: string | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

/** How much of a chat's last message the Unread card shows. */
const UNREAD_PREVIEW_LENGTH = 80;

export const dashboardBeforeRoutes = new Hono();

// GET /api/dashboard — all dashboard data in one call
dashboardBeforeRoutes.get('/', async (c) => {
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

    // 1. Tasks due today (mine, alone or with others)
    const dueToday = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      is_subtask: sql<boolean>`${tasks.parent_task_id} is not null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(tasks.org_id, user.org_id),
        eq(projects.is_deleted, false),
        eq(projects.is_archived, false),
        sql`${dueDaySql} = ${today}::date`,
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      ))
      .orderBy(tasks.priority, tasks.due_date, tasks.id);

    // 2. Tasks due this week (mine, alone or with others, excluding today)
    const dueThisWeek = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      is_subtask: sql<boolean>`${tasks.parent_task_id} is not null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(tasks.org_id, user.org_id),
        eq(projects.is_deleted, false),
        eq(projects.is_archived, false),
        sql`${dueDaySql} between ${tomorrow}::date and ${weekLastDay}::date`,
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      ))
      .orderBy(tasks.due_date, tasks.priority, tasks.id);

    // 3. Overdue tasks (mine, alone or with others)
    const overdue = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      is_subtask: sql<boolean>`${tasks.parent_task_id} is not null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(tasks.org_id, user.org_id),
        eq(projects.is_deleted, false),
        eq(projects.is_archived, false),
        overdueSql(today),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      ))
      .orderBy(tasks.priority, tasks.due_date, tasks.id);

    // 4. In-progress tasks (mine, alone or with others)
    const inProgress = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      updated_at: tasks.updated_at,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      is_subtask: sql<boolean>`${tasks.parent_task_id} is not null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
        eq(tasks.status, 'in_progress'),
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(tasks.org_id, user.org_id),
        eq(projects.is_deleted, false),
        eq(projects.is_archived, false),
      ))
      .orderBy(tasks.priority, tasks.due_date, tasks.id);

    // 4b. My Work — all non-terminal tasks where caller is the primary
    //     assignee OR listed as an additional assignee (Phase 0.3). This is
    //     the source-of-truth aggregation for the dashboard kanban.
    const myWork = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      updated_at: tasks.updated_at, assignee_id: tasks.assignee_id,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      is_subtask: sql<boolean>`${tasks.parent_task_id} is not null`,
    })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        eq(tasks.org_id, user.org_id),
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(projects.is_deleted, false),
        eq(projects.is_archived, false),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        sql`(${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id}))`,
      ))
      .orderBy(tasks.priority, tasks.due_date, tasks.id);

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

    // For each space, count messages after last_read_at and get last message
    const unreadSpaces = [];
    for (const s of userSpaces) {
      const [countResult] = await db.select({
        count: sql<number>`count(*)::int`,
      })
        .from(messages)
        .where(and(
          eq(messages.space_id, s.space_id),
          sql`${messages.created_at} > ${roomReadMarker(user.id)}`,
          eq(messages.is_deleted, false),
          sql`${messages.user_id} != ${user.id}`,
          sql`${messages.parent_id} IS NULL`,
        ));

      const unreadCount = countResult?.count || 0;
      if (unreadCount > 0) {
        const [lastMsg] = await db.select({
          content: messages.content,
          user_name: users.name,
          created_at: messages.created_at,
        })
          .from(messages)
          .innerJoin(users, eq(messages.user_id, users.id))
          .where(and(
            eq(messages.space_id, s.space_id),
            eq(messages.is_deleted, false),
            sql`${messages.parent_id} IS NULL`,
          ))
          .orderBy(desc(messages.created_at))
          .limit(1);

        unreadSpaces.push({
          space_id: s.space_id,
          space_name: s.space_name,
          space_type: s.space_type,
          unread_count: unreadCount,
          last_message: lastMsg?.content ?? null,
          last_message_by: lastMsg?.user_name || null,
          last_message_at: lastMsg?.created_at || null,
        });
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
    unreadSpaces.sort((a, b) => {
      const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
      const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
      return tb - ta;
    });

    // In a direct message the card draws the other one, so it is told what that is: an agent or a person.
    const directIds = unreadSpaces.filter((space) => space.space_type === 'dm').map((space) => space.space_id);
    const others = directIds.length > 0
      ? await db.select({ space_id: spaceMembers.space_id, kind: users.kind })
          .from(spaceMembers)
          .innerJoin(users, eq(spaceMembers.user_id, users.id))
          .where(and(inArray(spaceMembers.space_id, directIds), sql`${spaceMembers.user_id} != ${user.id}`))
      : [];
    const directKind = new Map(others.map((other) => [other.space_id, other.kind]));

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

    const activity = recentActivity.map(a => ({
      ...a,
      task_number: taskMap.get(a.task_id)?.number,
      task_title: taskMap.get(a.task_id)?.title,
      task_prefix: taskMap.get(a.task_id)?.project_prefix,
    }));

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
      ))
      .orderBy(projects.created_at, projects.id);

    const projectStats = [];
    for (const p of myProjects) {
      const [total] = await db.select({ count: sql<number>`count(*)::int` })
        .from(tasks).where(and(eq(tasks.project_id, p.id), eq(tasks.is_deleted, false), visibleTaskSql(user.id)));
      const [done] = await db.select({ count: sql<number>`count(*)::int` })
        .from(tasks).where(and(eq(tasks.project_id, p.id), eq(tasks.is_deleted, false), eq(tasks.status, 'done'), visibleTaskSql(user.id)));
      const [myCount] = await db.select({ count: sql<number>`count(*)::int` })
        .from(tasks).where(and(eq(tasks.project_id, p.id), eq(tasks.is_deleted, false), eq(tasks.assignee_id, user.id)));

      projectStats.push({
        ...p,
        total_tasks: total?.count || 0,
        done_tasks: done?.count || 0,
        my_tasks: myCount?.count || 0,
      });
    }

    // 8. Unread notification count
    // Count only notifications whose current source the reader can still see,
    // by the notification list's own rule (lib/native-mention-visibility.ts):
    // a guest's count leaves out notices of tasks hidden from them, and
    // nobody's counts a notice of a chat, message, wiki page or drive they can
    // no longer read.
    const [notifCount] = await db.select({ count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.org_id, user.org_id), eq(notifications.user_id, user.id), eq(notifications.is_read, false),
        nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`)));

    // 8b. Recent/pending agent activity for the cockpit surface. This keeps
    // the dashboard useful even when the frontend only renders a subset.
    const recentAgentActivity = await listWithContent(user, async (tx) => tx.select({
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
    })
      .from(agentActions)
      .leftJoin(agentEmployees, eq(agentActions.agent_employee_id, agentEmployees.id))
      .where(and(
        eq(agentActions.org_id, user.org_id),
        visibleCaptureActionSql(user),
        visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id }),
      ))
      .orderBy(desc(agentActions.created_at))
      .limit(12))
      .then(async ({ rows, answers }) => withViewerCanReview(user, await withApprovalReviewFacts(user, rows.map(redactActionContent), answers)));

    const recentDecisions = await db.select({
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
      .limit(5);

    // 9. Today's standup
    // The org standup is withheld from guests, matching POST /standup (S4-e).
    let standup: { summary: string; date: string; generator?: string; model?: string | null } | null = null;
    if (isWorkspaceMember(user.role)) {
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
          standup = {
            summary: todayStandup.summary,
            date: todayStandup.date.toISOString(),
            generator: typeof rawData?.generator === 'string' ? rawData.generator : undefined,
            model: typeof rawData?.model === 'string' ? rawData.model : null,
          };
        }
      } catch {}
    }

    // 10. Calendar events for today. Includes native events, imported ICS
    // feeds, and legacy Google calendar rows.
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
      unread_spaces: unreadSpaces.slice(0, 8).map((space) => ({ ...space, dm_kind: directKind.get(space.space_id) })),
      recent_activity: activity,
      projects: projectStats,
      unread_notifications: notifCount?.count || 0,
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
