import { Hono } from 'hono';
import { eq, and, desc, sql, lt, gte, inArray, type SQL } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { db } from '../lib/db.js';
import { documentTextParamsForViewer } from '../lib/document-draft-params.js';
import { withActionReceipts } from '../lib/agent-action-receipts.js';
import { withApprovalReviewFacts } from '../lib/approval-review-facts.js';
import { tasks, taskAssignees, projects, users, orgs, orgMembers, spaces, spaceMembers, messages, taskActivity, events, standups, peopleExpertise, peopleInteractions, peoplePatterns, agentActions, agentEmployees, wikiPages } from '@deft/db/schema';
import { generateDailyStandup, standupReadableBy } from '../lib/standup-automation.js';
import { listWithContent } from '../lib/action-content.js';
import { fallbackCandidateSql } from '../lib/action-fallback-approvers.js';
import { readActionRuleScope, visibleActionSql } from '../lib/agent-action-rule-scope.js';
import { moduleActionCandidateSql, redactActionContent } from '../lib/module-action-visibility.js';
import { viewerReviewAuthority } from '../lib/agent-approval-resolver.js';
import {readEmailCalendarOccurrences} from '../lib/email-calendar-projection.js';
import { messagePreviewTexts } from '../lib/message-preview-text.js';
import { DAYS_ROW_LIMIT, eventsOnDays } from '../lib/event-repeat.js';
import { liveHumanCalendarEventCondition } from '../lib/calendar-event-visibility.js';
import { withMeetingChannels } from '../lib/meeting-link.js';
import { calendarDayInZone, dueDaySql, getDayBoundaries, overdueSql, resolveViewerTimezone } from '../lib/task-dates.js';
import { toldTaskActivitySql, toldTaskActivityValueSql, visibleTaskCondition, visibleTaskSql } from '../lib/task-visibility.js';
import { withoutHiddenParents } from '../lib/task-parent-projection.js';
import { fullWorkspaceViewSql } from '../lib/people-visibility-sql.js';
import { projectOrder } from '../lib/project-order.js';
import { visibleListedProjectSql } from '../lib/project-visibility.js';
import { visibleLiveMemberForOrg } from '../lib/member-visibility.js';
import { countedMessageSql } from '../lib/thread-turns.js';
import { peopleViewer, personVisibleSql, type PeopleViewer } from '../lib/people-visibility.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { decisionState } from '../lib/wiki-low-confidence.js';
import { additionalAssigneesByTask } from '../lib/task-additional-assignees.js';

/** Full workspace members; guests and unresolved roles are excluded from org-wide standups. */
function isWorkspaceMember(role: string | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

/** How much of a chat's last message the Unread card shows. */
const UNREAD_PREVIEW_LENGTH = 80;

/**
 * How many of Home's top-level reads run at once. The ordinary pool holds four connections: of those, one may be held
 * by a listener that stays open and one is left for other callers. What one read does inside itself is as it was:
 * the approval facts and the mention names have side-by-side lookups of their own.
 */
const HOME_READ_CONCURRENCY = 2;

/**
 * Runs independent reads in their order, on `start` lanes to begin with. A read that finds there is something to read
 * calls `widen`, and from then on up to `limit` run at a time. Each result is given under its read's name. After one
 * fails no further read starts; those already running finish, and then the first failure is thrown.
 */
async function readTogether<T extends Record<string, () => Promise<unknown>>>(
  start: number, limit: number, reads: (widen: () => void) => T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results: Record<string, unknown> = {};
  const failures: unknown[] = [];
  const lanes: Array<Promise<void>> = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (failures.length === 0 && next < queue.length) {
      const [name, read] = queue[next++]!;
      try {
        results[name] = await read();
      } catch (error) {
        failures.push(error);
      }
    }
  };
  const widen = () => {
    while (lanes.length < limit) lanes.push(lane());
  };
  const queue = Object.entries<() => Promise<unknown>>(reads(widen));
  while (lanes.length < start) lanes.push(lane());
  // By index: a lane may be added while an earlier one is waited for. A lane never rejects.
  for (let at = 0; at < lanes.length; at += 1) await lanes[at];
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

    // The person's open tasks, by the rule of My Tasks (lib/my-tasks.ts): theirs alone or with others, no templates.
    // My Tasks lists no subtasks, so each row says whether it is one and the web counts them apart.
    const workRows = await db.select({
      id: tasks.id, number: tasks.number, title: tasks.title,
      status: tasks.status, priority: tasks.priority, due_date: tasks.due_date,
      updated_at: tasks.updated_at, assignee_id: tasks.assignee_id,
      project_name: projects.name, project_prefix: projects.prefix, project_color: projects.color,
      dueToday: sql<boolean>`(${dueDaySql} = ${today}::date) is true`,
      dueThisWeek: sql<boolean>`(${dueDaySql} between ${tomorrow}::date and ${weekLastDay}::date) is true`,
      overdue: sql<boolean>`(${overdueSql(today)}) is true`,
      inProgress: sql<boolean>`${tasks.status} = 'in_progress'`,
      parent_task_id: tasks.parent_task_id,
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
    const visibleWorkRows = await withoutHiddenParents(workRows, user.org_id, user.id);

    let viewerPromise: Promise<PeopleViewer> | null = null;
    const readViewer = () => (viewerPromise ??= peopleViewer(user.org_id, user.id));

    // The other reads do not depend on each other; each gives the same rows whatever order they finish in. With
    // nothing in My Work they run one at a time until one finds chats or projects: a second connection would only wait
    // beside the first while there is nothing to read.
    const {
      workAdditional,
      unread,
      activity, projectStats, recentAgentActivity, recentDecisions, standup, calendarEvents,
    } = await readTogether(visibleWorkRows.length > 0 ? HOME_READ_CONCURRENCY : 1, HOME_READ_CONCURRENCY, (widen) => ({
      workAdditional: async () => additionalAssigneesByTask(
        visibleWorkRows.map((row) => row.id),
        { orgId: user.org_id, userId: user.id, context: c },
      ),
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
        if (userSpaces.length > 0) widen();

        // One statement for the chats with unread ones: each one's count and its last message. A chat with nothing
        // unread has no row. The chats' ids go as one value, so the statement is the same at any number of chats.
        // A message carries its chat's workspace, which leads the index both reads of a chat use
        // (message_counted_org_space_created_idx).
        const inChat = and(
          eq(messages.org_id, user.org_id),
          eq(messages.space_id, spaceMembers.space_id),
          countedMessageSql(),
        );
        // Only messages after the read marker are read. It is compared in SQL to keep its microseconds, and without
        // one the whole chat is unread, as roomReadMarker (lib/room-read-marker.ts) has it.
        const unread = db.select({ count: sql<number>`count(*)::int`.as('unread_count') })
          .from(messages)
          .where(and(
            inChat,
            sql`${messages.created_at} > COALESCE(${spaceMembers.last_read_at}, 'epoch'::timestamp)`,
            sql`${messages.user_id} != ${user.id}`,
          ))
          .as('unread');
        // The last message: the newest, and of messages with one time the one with the highest id. Every chat's is
        // read by this rule, on the card or not, since all of them share one lookup of mention names below.
        const latest = db.select({
          content: messages.content,
          user_name: users.name,
          created_at: messages.created_at,
        })
          .from(messages)
          .innerJoin(users, eq(messages.user_id, users.id))
          .where(inChat)
          .orderBy(desc(messages.created_at), desc(messages.id))
          .limit(1)
          .as('latest');
        const found = userSpaces.length > 0
          ? await db.select({
              space_id: spaceMembers.space_id,
              count: unread.count,
              content: latest.content,
              user_name: latest.user_name,
              created_at: latest.created_at,
            })
              .from(spaceMembers)
              .innerJoinLateral(unread, sql`${unread.count} > 0`)
              .innerJoinLateral(latest, sql`true`)
              .where(and(
                eq(spaceMembers.user_id, user.id),
                sql`${spaceMembers.space_id} = any(${sql.param(userSpaces.map((s) => s.space_id))}::text[])`,
              ))
          : [];
        const foundOf = new Map(found.map((row) => [row.space_id, row]));
        // In the order of the person's chats, which is what equal times keep after the sort below.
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
              .where(and(sql`${spaceMembers.space_id} = any(${sql.param(directIds)}::text[])`, sql`${spaceMembers.user_id} != ${user.id}`))
          : [];
        const directKind = new Map(others.map((other) => [other.space_id, other.kind]));
        return { unreadSpaces, directKind };
      },
      activity: async () => {
        // 6. Recent activity (last 15 items relevant to me)
        const viewer = await readViewer();
        return db.select({
          id: taskActivity.id,
          action: taskActivity.action,
          field: taskActivity.field,
          old_value: toldTaskActivityValueSql(taskActivity.old_value, {}, viewer),
          new_value: toldTaskActivityValueSql(taskActivity.new_value, {}, viewer),
          created_at: taskActivity.created_at,
          user_name: users.name,
          user_kind: users.kind,
          task_id: taskActivity.task_id,
          task_number: tasks.number,
          task_title: tasks.title,
          task_prefix: projects.prefix,
        })
          .from(taskActivity)
          .leftJoin(users, eq(taskActivity.user_id, users.id))
          .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(
            eq(taskActivity.org_id, user.org_id),
            eq(tasks.org_id, user.org_id),
            eq(tasks.is_deleted, false),
            eq(projects.is_deleted, false),
            eq(projects.is_archived, false),
            visibleTaskCondition(user.id, user.org_id),
            toldTaskActivitySql([fullWorkspaceViewSql(user.id, sql`${user.org_id}`)]),
          ))
          .orderBy(desc(taskActivity.created_at))
          .limit(15);
      },
      projectStats: async () => {
        // 7. My projects with stats. A guest is not shown a project's task
        // counter: it counts tasks hidden from them too (lib/task-visibility.ts).
        const guestViewer = (await readViewer()).guest;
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
            visibleListedProjectSql(user.id, user.org_id),
          ))
          .orderBy(...projectOrder);
        if (myProjects.length > 0) widen();

        // Count visible tasks once per project, including shared assignments in My Tasks.
        // The person's shared assignments are read once for the whole count, not looked up for each task.
        const counts = myProjects.length > 0
          ? await db.select({
              project_id: tasks.project_id,
              total: sql<number>`count(*)::int`,
              done: sql<number>`(count(*) filter (where ${tasks.status} = 'done'))::int`,
              mine: sql<number>`(count(*) filter (where ${tasks.assignee_id} = ${user.id} OR ${tasks.id} IN (SELECT ${taskAssignees.task_id} FROM ${taskAssignees} WHERE ${taskAssignees.user_id} = ${user.id})))::int`,
            })
              .from(tasks)
              .where(and(
                sql`${tasks.project_id} = any(${sql.param(myProjects.map((p) => p.id))}::text[])`,
                eq(tasks.org_id, user.org_id),
                eq(tasks.is_deleted, false),
                visibleTaskSql(user.id, undefined, user.org_id),
              ))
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
      // 8b. Recent/pending agent activity for the cockpit surface. This keeps
      // the dashboard useful even when the frontend only renders a subset.
      recentAgentActivity: async () => {
        const { rows, answers } = await listWithContent(user, (tx) => listNewestVisibleActions(tx, user, {
          limit: 12,
          read: (where) => tx.select({
            id: agentActions.id,
            action: agentActions.action,
            source: agentActions.source,
            approval_tier: agentActions.approval_tier,
            approval_status: agentActions.approval_status,
            created_at: agentActions.created_at,
            executed_at: agentActions.executed_at,
            error: agentActions.error,
            // Where a capture came from, for its link below. Of any other action these are part of its content.
            source_space_id: sql<string | null>`CASE WHEN ${agentActions.source} = 'defty_capture' THEN COALESCE(${agentActions.params}->>'source_space_id',${agentActions.params}->>'origin_space_id',${agentActions.params}->>'space_id') END`,
            source_message_id: sql<string | null>`CASE WHEN ${agentActions.source} = 'defty_capture' THEN ${agentActions.params}->>'source_message_id' END`,
            // Which agent it is, for `listWithContent`.
            agent_employee_id: agentActions.agent_employee_id,
            employee_name: agentEmployees.name,
            employee_slug: agentEmployees.slug,
            fallback_candidate: fallbackCandidateSql(user),
          })
            .from(agentActions)
            .leftJoin(agentEmployees, eq(agentActions.agent_employee_id, agentEmployees.id))
            .where(where)
            .orderBy(desc(agentActions.created_at), desc(agentActions.id))
            .limit(12),
        }), { assignFallback: true });
        const shown = await withViewerCanReview(user, await withApprovalReviewFacts(user, rows.map(({ agent_employee_id: _agent, fallback_candidate: _candidate, ...row }) => redactActionContent(row)), answers));
        return shown;
      },
      recentDecisions: async () => {
        const rows = await db.select({
          id: wikiPages.id,
          title: wikiPages.title,
          slug: wikiPages.slug,
          summary: wikiPages.summary,
          updated_at: wikiPages.updated_at,
          type: wikiPages.type,
          tags: wikiPages.tags,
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
        // Said only of one that no longer holds.
        return rows.map(({ type, tags, ...decision }) => ({ ...decision, ...(decisionState({ type, tags }).is_reversed && { is_reversed: true }) }));
      },
      // 9. Today's standup
      // The org standup is withheld from guests, matching POST /standup (S4-e).
      // It is written once per workspace day (standup-automation.ts), so it is today's when it is from the workspace's
      // day or from the viewer's own. The newest one the viewer may read: an older kind belongs to one person only.
      standup: async (): Promise<{ summary: string; date: string; generator?: string; model?: string | null } | null> => {
        if (!isWorkspaceMember(user.role)) return null;
        try {
          // Longer than any day, also one on which the clocks change.
          const around = 48 * 60 * 60 * 1000;
          const near = await db
            .select({ summary: standups.summary, date: standups.date, raw_data: standups.raw_data, generated_by: standups.generated_by, zone: orgs.timezone })
            .from(standups)
            .innerJoin(orgs, eq(orgs.id, standups.org_id))
            .where(
              and(
                eq(standups.org_id, user.org_id),
                gte(standups.date, new Date(now.getTime() - around)),
                lt(standups.date, new Date(now.getTime() + around)),
              ),
            )
            .orderBy(desc(standups.created_at), desc(standups.id));
          const todayStandup = near.find((standup) => standupReadableBy(standup, user)
            && [viewerTz, standup.zone ?? ''].some((zone) => calendarDayInZone(zone, 0, standup.date) === calendarDayInZone(zone, 0, now)));

          if (todayStandup) {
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
          const read = (onDays: SQL) => db.select({
            id: events.id, title: events.title, url: events.url,
            timestamp: events.timestamp, metadata: events.metadata,
          })
            .from(events)
            .where(and(
              liveHumanCalendarEventCondition(user.org_id, user.id),
              inArray(events.source, ['native', 'ics', 'google_calendar']),
              eq(events.event_type, 'calendar_event'),
              onDays,
              sql`${events.metadata}->'email_invitation'->>'schema_version' IS DISTINCT FROM 'deft.email_calendar_event.v1'`,
            ))
            .orderBy(events.timestamp)
            .limit(DAYS_ROW_LIMIT);
          calendarEvents = await withMeetingChannels(
            { orgId: user.org_id, userId: user.id },
            await eventsOnDays({ start: todayStart, end: todayEnd, from: today, to: today }, (single, repeating) => unionAll(read(single), read(repeating))),
          );
          calendarEvents = [...calendarEvents, ...await readEmailCalendarOccurrences(db, { org_id: user.org_id, owner_user_id: user.id, from: todayStart, to: todayEnd })];
        } catch {}
        return calendarEvents.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()).slice(0, 10);
      },
    }));
    const myWork = [];
    const dueToday = [];
    const dueThisWeek = [];
    const inProgress = [];
    const overdue = [];
    // A parent that this person may not see is none to them.
    for (const { dueToday: todayTask, dueThisWeek: weekTask, overdue: late, inProgress: started, parent_task_id: parent, ...row } of visibleWorkRows) {
      const task = {
        ...row,
        is_subtask: parent !== null,
        additional_assignees: workAdditional.get(row.id) ?? [],
      };
      myWork.push(task);
      const { assignee_id, ...own } = task;
      if (started) {
        inProgress.push(own);
      }
      const { updated_at, ...dated } = own;
      if (todayTask) {
        dueToday.push(dated);
      }
      if (weekTask) {
        dueThisWeek.push(dated);
      }
      if (late) {
        overdue.push(dated);
      }
    }
    // The stable sort keeps the database's order for tasks due at the same time.
    dueThisWeek.sort((a, b) => a.due_date!.getTime() - b.due_date!.getTime());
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
        ...(decision.is_reversed && { is_reversed: true }),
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
    const weekStart = (weeksAgo: number) => new Date(now.getTime() - weeksAgo * 7 * 24 * 60 * 60 * 1000);
    const oneWeekAgo = weekStart(1);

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

    // 2. Pace — tasks completed per week for the last 4 weeks. The last one is the week of tasks_completed, today included.
    const completed = (start: Date, end?: Date) => sql<number>`count(*) filter (where ${and(
      gte(taskActivity.created_at, start),
      end && lt(taskActivity.created_at, end),
    )})::int`;
    const [counts] = await db
      .select({
        first: completed(weekStart(4), weekStart(3)),
        second: completed(weekStart(3), weekStart(2)),
        third: completed(weekStart(2), oneWeekAgo),
        last: completed(oneWeekAgo),
      })
      .from(taskActivity)
      .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
      .where(and(
        eq(taskActivity.org_id, user.org_id),
        eq(tasks.org_id, user.org_id),
        eq(taskActivity.user_id, user.id),
        eq(taskActivity.action, 'status_changed'),
        sql`${taskActivity.new_value} = 'done'`,
        gte(taskActivity.created_at, weekStart(4)),
      ));
    const pace = [counts?.first, counts?.second, counts?.third, counts?.last].map((count, index) => ({
      week: weekStart(4 - index).toISOString().split('T')[0]!,
      completed: Number(count ?? 0),
    }));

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

    return c.json({
      activity: {
        messages_sent: messagesSent,
        tasks_completed: pace[3]!.completed,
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

  const { rows: activityRows, answers } = await listWithContent(user, (tx) => listNewestVisibleActions(tx, user, {
    limit: 20,
    filter: inArray(agentActions.approval_status, ['approved', 'pending']),
    read: (where) => tx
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
        fallback_candidate: fallbackCandidateSql(user),
      })
      .from(agentActions)
      .where(where)
      .orderBy(desc(agentActions.created_at), desc(agentActions.id))
      .limit(20),
  }), { assignFallback: true });
  // M7 fix round 3: a document draft's text only for the person who asked.
  const recentActions = activityRows.map((row) => {
    const { user_id: _requester, fallback_candidate: _candidate, ...shown } = documentTextParamsForViewer(row, user.id);
    return shown;
  });

  const shownActions = await withApprovalReviewFacts(user, recentActions.map(redactActionContent), answers);
  return c.json(await withActionReceipts(user, await withViewerCanReview(user, shownActions)));
});

const NEWEST_ACTION_CANDIDATES = 60;

/**
 * Lists the newest `limit` visible actions on `tx`'s snapshot (`ONE_SNAPSHOT`).
 * Reads up to `NEWEST_ACTION_CANDIDATES` candidate ids first, narrows the
 * visibility rules to their scope, and runs the full statement only when
 * fewer than `limit` pass and more candidates remain.
 */
async function listNewestVisibleActions<T>(
  tx: Parameters<Parameters<typeof listWithContent>[1]>[0],
  user: { id: string; org_id: string; role?: string },
  options: {
    limit: number;
    filter?: SQL;
    read: (where: SQL) => PromiseLike<T[]>;
  },
): Promise<T[]> {
  const cheap = and(
    eq(agentActions.org_id, user.org_id),
    options.filter,
    // Wider than the rules below, which decide: it only spares hidden rows their lookups.
    moduleActionCandidateSql(user.role, { userId: user.id, orgId: user.org_id }),
  )!;
  const candidates = await tx
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(cheap)
    .orderBy(desc(agentActions.created_at), desc(agentActions.id))
    .limit(NEWEST_ACTION_CANDIDATES);
  if (candidates.length === 0) return [];
  const ids = candidates.map((row) => row.id);
  const among = sql`${agentActions.org_id} = ${user.org_id} AND ${agentActions.id} = ANY(${sql.param(ids)}::text[])`;
  const scope = await readActionRuleScope(tx, sql`FROM ${agentActions} WHERE ${among}`);
  if (!scope) return [];
  const narrowed = await options.read(and(among, visibleActionSql(user, scope))!);
  if (narrowed.length >= options.limit || ids.length < NEWEST_ACTION_CANDIDATES) return narrowed;
  return options.read(and(cheap, visibleActionSql(user))!);
}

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
