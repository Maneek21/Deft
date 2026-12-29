/**
 * Pure dashboard helpers (no React / browser side effects) so every rule can be
 * tested directly under node:test without DOM mocks.
 */
import { TASK_STATUS_VISUALS } from '@/lib/task-visuals';
import type { DashboardCore, HealthCard, Task } from './facade';
import type { BreakpointLayoutEntry, DashboardLayout, WidgetPlacement } from './widget-types';

export const MY_WORK_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review'] as const;
export type MyWorkStatus = (typeof MY_WORK_STATUSES)[number];

/** Home's own tasks, split into those My Tasks lists and the subtasks it does not, so a number and the page it opens agree. */
export function splitSubtasks(tasks: readonly Task[]): { tasks: Task[]; subtasks: Task[] } {
  return { tasks: tasks.filter((task) => !task.is_subtask), subtasks: tasks.filter((task) => task.is_subtask) };
}

export function isGuestRole(role?: string | null): boolean {
  return role === 'guest';
}

/**
 * Home's unread summary from the very counts the Chat badge adds up (the app
 * layout's per-space counts from /api/spaces/unread, kept live by the socket),
 * so the two never disagree (Q18). The dashboard's own list is only its eight
 * busiest spaces, so a sum of it fell short of the badge.
 */
export function unreadSummary(counts: ReadonlyMap<string, number>): { total: number; spaces: number } {
  let total = 0;
  let spaces = 0;
  for (const count of counts.values()) {
    if (count > 0) { total += count; spaces += 1; }
  }
  return { total, spaces };
}

/** What Home says of the open items in Notifications' Needs you lane (Q17). */
export function laneWaitingText(open: number): string {
  return open === 1 ? 'One item is waiting in Notifications.' : `${open} items are waiting in Notifications.`;
}

/**
 * Whether Home may say "A clear slate today": only when every count it rests
 * on was read and is zero. A count that is loading, failed or was left out of
 * an answer is not a zero (Q17, Q18), and neither is an approval queue still
 * loading or refused.
 */
export function isClearSlate(state: {
  badge: number;
  badgeKnown: boolean;
  /** Open items in the Needs you lane; null while not known. */
  laneOpen: number | null;
  /** Whether the Chat badge's unread counts have been read. */
  unreadKnown: boolean;
  approvalsLoading: boolean;
  approvalsFailed: boolean;
  approvalsDenied: boolean;
  activityUnsure: boolean;
  agentError: boolean;
}): boolean {
  return state.badgeKnown && state.badge === 0 && state.laneOpen === 0 && state.unreadKnown
    && !state.approvalsLoading && !state.approvalsFailed && !state.approvalsDenied
    && !state.activityUnsure && !state.agentError;
}

/**
 * Whether Home offers New task (Q16). A member with no project still lands
 * somewhere useful: Tasks offers Create project. A guest can't create a
 * project (Tasks says so and offers nothing), so a guest is offered New task
 * only once Home knows they have a project to add it to. `projects` is the
 * dashboard's list, read with the same visibility rule as Tasks' own list.
 */
export function canOfferNewTask(isGuest: boolean, projects: readonly unknown[] | null | undefined): boolean {
  if (!isGuest) return true;
  return (projects?.length ?? 0) > 0;
}

/**
 * Strip retired/unknown widget placements from a persisted layout without
 * losing positions or configs of any remaining widgets. Returns null only if
 * the saved layout had placements and every single one was unknown, so callers
 * can fall back to the default layout rather than an empty canvas.
 */
export function sanitizeSavedLayout(
  layout: DashboardLayout,
  hasWidget: (widgetId: string) => boolean,
): DashboardLayout | null {
  const validPlacements = layout.placements.filter((p) => hasWidget(p.widgetId));
  if (layout.placements.length > 0 && validPlacements.length === 0) {
    return null;
  }
  const validIds = new Set(validPlacements.map((p) => p.instanceId));
  const prune = (entries?: BreakpointLayoutEntry[]) =>
    entries ? entries.filter((e) => validIds.has(e.i)) : undefined;

  const overrides = layout.responsiveLayouts;
  return {
    version: 2,
    placements: validPlacements,
    responsiveLayouts: overrides
      ? {
          md: prune(overrides.md),
          sm: prune(overrides.sm),
          xs: prune(overrides.xs),
          xxs: prune(overrides.xxs),
        }
      : undefined,
  };
}

/**
 * Find the first collision-free (x, y) slot on a `cols`-column grid for a new
 * widget of size `{ w, h }`, scanning top-to-bottom then left-to-right.
 */
export function findFirstFreeSlot(
  placements: ReadonlyArray<Pick<WidgetPlacement, 'x' | 'y' | 'w' | 'h'>>,
  size: { w: number; h: number },
  cols = 12,
): { x: number; y: number } {
  const w = Math.max(1, Math.min(size.w, cols));
  const h = Math.max(1, size.h);
  const maxY = placements.reduce((m, p) => Math.max(m, p.y + p.h), 0);

  const collides = (x: number, y: number) =>
    placements.some((p) => x < p.x + p.w && x + w > p.x && y < p.y + p.h && y + h > p.y);

  for (let y = 0; y <= maxY; y++) {
    for (let x = 0; x <= cols - w; x++) {
      if (!collides(x, y)) return { x, y };
    }
  }
  return { x: 0, y: maxY };
}

/**
 * The dashboard is loaded once, and the approvals queue is asked again every few seconds. A request the queue no
 * longer holds was decided, here or elsewhere, so its row goes. `ids` is null until the queue has answered.
 */
export function withoutDecided(core: DashboardCore | null, ids: readonly string[] | null | undefined): DashboardCore | null {
  if (!core?.attention || !ids) return core;
  return { ...core, attention: core.attention.filter((item) => item.kind !== 'agent_approval' || !item.action_id || ids.includes(item.action_id)) };
}

/** Whether an approval the viewer can review is waiting (attention kind agent_approval). */
/**
 * Approvals waiting for the viewer: the reviewer-gated pending queue (the
 * Inbox's own list, from usePendingApprovals), or the approvals among the
 * home page's recent activity if those are more. The recent list alone can
 * miss an older approval.
 */
export function waitingApprovalCount(core: DashboardCore | null, pendingApprovals = 0): number {
  const recent = core?.attention?.filter((item) => item.kind === 'agent_approval').length ?? 0;
  return Math.max(recent, pendingApprovals);
}

export function hasWaitingApproval(core: DashboardCore | null, pendingApprovals = 0): boolean {
  return waitingApprovalCount(core, pendingApprovals) > 0;
}

/**
 * Determine what the Hero lede should show. Never treats a load failure or
 * missing core payload as "A clear slate today".
 */
export function heroLedeState(
  core: DashboardCore | null,
  coreError: string | null,
  pendingApprovals = 0,
  /** The Chat badge's total (unreadSummary); without it, the dashboard's own list. */
  unreadTotal?: number,
): 'error' | 'empty' | 'summary' {
  if (coreError || !core) return 'error';
  const totalUnread = unreadTotal ?? core.unread_spaces.reduce((s, u) => s + u.unread_count, 0);
  if (
    core.due_today.length === 0 &&
    core.in_progress.length === 0 &&
    totalUnread === 0 &&
    core.overdue.length === 0 &&
    // The clear-slate line says the inbox is empty, so not while an approval waits.
    !hasWaitingApproval(core, pendingApprovals)
  ) {
    return 'empty';
  }
  return 'summary';
}

/**
 * Safely normalize a 1:1 prep list field:
 * - non-empty string -> single-item array
 * - array -> filtered to non-empty trimmed strings
 * - anything else -> empty array
 */
export function normalizePrepList(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** Resolve a 1:1 prep's report display name, avoiding the generic placeholder whenever a real name exists. */
export function resolvePrepReportName(
  prep: {
    report_id?: string | null;
    report_name?: string | null;
    prep_content?: Record<string, unknown> | null;
  },
  healthCards?: ReadonlyArray<Pick<HealthCard, 'userId' | 'name'>>,
): string {
  const candidates = [
    prep.report_name,
    typeof prep.prep_content?.reportName === 'string' ? prep.prep_content.reportName : null,
    typeof prep.prep_content?.report_name === 'string' ? prep.prep_content.report_name : null,
    prep.report_id && healthCards
      ? healthCards.find((c) => c.userId === prep.report_id)?.name ?? null
      : null,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && trimmed !== 'Team member') return trimmed;
    }
  }
  return 'Team member';
}

/** Group My work tasks across all active statuses, including backlog. */
export function bucketMyWorkTasks(tasks: ReadonlyArray<Task>): Record<MyWorkStatus, Task[]> {
  const buckets: Record<MyWorkStatus, Task[]> = {
    backlog: [],
    todo: [],
    in_progress: [],
    in_review: [],
  };
  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (t.status in buckets) {
      buckets[t.status as MyWorkStatus].push(t);
    }
  }
  return buckets;
}

const ACTION_DISPLAY_NAMES: Record<string, string> = {
  wiki_write: 'Wiki update',
  create_task: 'Create task',
  task_create: 'Create task',
  update_task: 'Update task',
  task_update: 'Update task',
  update_task_status: 'Update task status',
  assign_task: 'Assign task',
  post_message: 'Post message',
  send_message: 'Post message',
  message_post: 'Post message',
  post_thread_reply: 'Thread reply',
  add_knowledge: 'Add knowledge',
  create_note: 'Create note',
  note_to_wiki: 'Save note to wiki',
  write_canvas: 'Update canvas',
  create_reminder: 'Create reminder',
  app_reminder_propose: 'Reminder in an app',
  link_decision_to_tasks: 'Link decision to tasks',
  mark_decision_implemented: 'Mark decision implemented',
  request_skill_install: 'Install skill',
  openclaw_exec_approval: 'Run command',
  openclaw_plugin_approval: 'Use plugin',
  module_record_create: 'New App record',
  module_record_bulk_create: 'App record import',
  module_record_update: 'App record update',
  module_record_archive: 'App record archive',
  module_record_task_link: 'Link App record to task',
  module_record_task_unlink: 'Unlink App record from task',
};

export function humanizeAgentActionName(rawAction: string): string {
  const key = rawAction.trim();
  if (!key) return 'Action';
  const mapped = ACTION_DISPLAY_NAMES[key];
  if (mapped) return mapped;
  // People read "App" where action names say "module" (lib/tool-display.ts).
  const spaced = key.replace(/_/g, ' ').replace(/\bmodules\b/g, 'Apps').replace(/\bmodule\b/g, 'App');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Replace raw snake_case action suffixes in Hero attention chips with human-readable labels. */
export function formatAttentionTitle(item: { title: string; kind?: string }): string {
  const match = item.title.match(/^(.+?\s+(?:needs approval|action failed):\s*)([a-z][a-z0-9_]*)$/);
  if (!match) return item.title;
  return `${match[1]}${humanizeAgentActionName(match[2]!)}`;
}

/** Format a YYYY-MM-DD calendar date key without timezone day-shift. */
export function formatCalendarDayHeading(dateKey: string): string {
  const parsed = new Date(`${dateKey}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return dateKey;
  return parsed.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Accessible full-date label for a calendar day cell button. */
export function formatCalendarDayAriaLabel(date: Date, itemCount = 0): string {
  const fullDate = date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  if (itemCount <= 0) return fullDate;
  return `${fullDate}, ${itemCount} item${itemCount === 1 ? '' : 's'}`;
}

/** Single-letter local avatar for the Links widget (no external favicon requests). */
export function linkTileLetter(label: string, url: string): string {
  const fromLabel = label.trim().match(/[A-Za-z0-9]/)?.[0];
  if (fromLabel) return fromLabel.toUpperCase();
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const fromHost = host.match(/[A-Za-z0-9]/)?.[0];
    if (fromHost) return fromHost.toUpperCase();
  } catch {
    const fromUrl = url.trim().match(/[A-Za-z0-9]/)?.[0];
    if (fromUrl) return fromUrl.toUpperCase();
  }
  return '';
}

/** Show first-day starter cards only on genuinely new single-person workspaces with no projects. */
export function shouldShowStarterCards(args: {
  loaded: boolean;
  onboardingCompleted: boolean;
  projectCount: number;
  humanMemberCount: number;
  role?: string | null;
}): boolean {
  if (!args.loaded) return false;
  if (args.onboardingCompleted) return false;
  if (isGuestRole(args.role)) return false;
  if (args.projectCount > 0) return false;
  if (args.humanMemberCount > 1) return false;
  return true;
}

export type DashboardNudge =
  | { id: string; label: string; detail: string; kind: 'link'; href: string; accent?: string }
  | { id: string; label: string; detail: string; kind: 'standup'; accent?: string };

/** Build honest dashboard nudges whose copy matches what clicking actually does. */
export function buildDashboardNudges(
  core: DashboardCore,
  opts: { isGuest: boolean },
): DashboardNudge[] {
  const nudges: DashboardNudge[] = [];
  const late = splitSubtasks(core.overdue);
  const unreadTotal = core.unread_spaces.reduce((s, u) => s + u.unread_count, 0);
  const reviewN = splitSubtasks(core.my_work.filter((t) => t.status === 'in_review')).tasks.length;

  if (late.tasks.length > 0) {
    nudges.push({
      id: 'overdue',
      label: `${late.tasks.length} overdue task${late.tasks.length === 1 ? '' : 's'}`,
      detail: 'Open your overdue tasks.',
      kind: 'link',
      href: '/tasks?view=my&dueDate=overdue',
      accent: 'var(--status-red)',
    });
  } else if (late.subtasks[0]) {
    const [first] = late.subtasks;
    nudges.push({
      id: 'overdue',
      label: `${late.subtasks.length} overdue subtask${late.subtasks.length === 1 ? '' : 's'}`,
      detail: `Open ${first.project_prefix}-${first.number}.`,
      kind: 'link',
      href: `/tasks?task=${first.project_prefix}-${first.number}`,
      accent: 'var(--status-red)',
    });
  }
  if (!core.standup && !opts.isGuest) {
    nudges.push({
      id: 'standup',
      label: 'Daily standup',
      detail: 'Generate today\u2019s standup.',
      kind: 'standup',
      accent: 'var(--status-amber)',
    });
  }
  if (unreadTotal > 10) {
    nudges.push({
      id: 'unread',
      label: `${unreadTotal} unread message${unreadTotal === 1 ? '' : 's'}`,
      detail: 'Open chat to catch up.',
      kind: 'link',
      href: '/chat',
      accent: 'var(--status-blue)',
    });
  }
  if (reviewN > 0) {
    nudges.push({
      id: 'review',
      label: `${reviewN} task${reviewN === 1 ? '' : 's'} in review`,
      detail: 'Open your tasks in review.',
      kind: 'link',
      href: '/tasks?view=my&status=in_review',
      accent: TASK_STATUS_VISUALS.in_review.fg,
    });
  }
  if (core.projects.some((p) => p.total_tasks > 0 && p.done_tasks / p.total_tasks > 0.8)) {
    nudges.push({
      id: 'project',
      label: 'Project nearly complete',
      detail: 'Open chat to wrap up.',
      kind: 'link',
      href: '/chat',
      accent: 'var(--status-green)',
    });
  }

  return nudges;
}
