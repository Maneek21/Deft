import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentActivityCopy } from '../src/lib/agent-activity-copy';
import { registerBuiltInWidgets } from '../src/app/(app)/dashboard/widgets/index';
import { getWidget } from '../src/app/(app)/dashboard/lib/registry';
import { WidgetErrorBoundary } from '../src/app/(app)/dashboard/grid/widget-shell';
import {
  bucketMyWorkTasks,
  buildDashboardNudges,
  findFirstFreeSlot,
  formatAttentionTitle,
  formatCalendarDayHeading,
  heroLedeState,
  isGuestRole,
  linkTileLetter,
  normalizePrepList,
  resolvePrepReportName,
  sanitizeSavedLayout,
  shouldShowStarterCards,
} from '../src/app/(app)/dashboard/lib/dashboard-helpers';
import type { DashboardCore, Task } from '../src/app/(app)/dashboard/lib/facade';
import type { DashboardLayout } from '../src/app/(app)/dashboard/lib/widget-types';

const dashboardDir = path.resolve(import.meta.dirname, '../src/app/(app)/dashboard');
const readDashboardFile = (rel: string) => fs.readFileSync(path.join(dashboardDir, rel), 'utf8');

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? 't-1',
    title: overrides.title ?? 'Ship release',
    status: overrides.status ?? 'todo',
    priority: overrides.priority ?? 'p2',
    project_prefix: overrides.project_prefix ?? 'ENG',
    project_name: overrides.project_name ?? 'Engineering',
    number: overrides.number ?? 1,
    due_date: overrides.due_date ?? null,
  };
}

function makeCore(overrides: Partial<DashboardCore> = {}): DashboardCore {
  return {
    greeting: 'Good morning',
    standup: null,
    due_today: [],
    due_this_week: [],
    overdue: [],
    in_progress: [],
    my_work: [],
    unread_spaces: [],
    recent_activity: [],
    projects: [],
    ...overrides,
  };
}

test('2a: Pinned and Mentions placeholder widgets are unregistered and saved layouts preserve remaining widgets', () => {
  registerBuiltInWidgets();
  assert.equal(getWidget('deft.pinned'), undefined, 'deft.pinned must be unregistered');
  assert.equal(getWidget('deft.mentions'), undefined, 'deft.mentions must be unregistered');
  assert.ok(getWidget('deft.today'), 'core widgets remain registered');

  const saved: DashboardLayout = {
    version: 2,
    placements: [
      { instanceId: 'pinned-1', widgetId: 'deft.pinned', x: 0, y: 0, w: 4, h: 3 },
      { instanceId: 'today', widgetId: 'deft.today', x: 4, y: 0, w: 8, h: 4, config: { compact: true } },
      { instanceId: 'mentions-1', widgetId: 'deft.mentions', x: 0, y: 3, w: 4, h: 3 },
      { instanceId: 'unread', widgetId: 'deft.unread', x: 8, y: 4, w: 4, h: 3 },
    ],
    responsiveLayouts: {
      md: [
        { i: 'pinned-1', x: 0, y: 0, w: 4, h: 3 },
        { i: 'today', x: 4, y: 0, w: 8, h: 4 },
        { i: 'mentions-1', x: 0, y: 3, w: 4, h: 3 },
        { i: 'unread', x: 8, y: 4, w: 4, h: 3 },
      ],
    },
  };

  const sanitized = sanitizeSavedLayout(saved, (id) => Boolean(getWidget(id)));
  assert.ok(sanitized, 'sanitized layout should be returned');
  assert.deepEqual(
    sanitized!.placements.map((p) => ({ id: p.instanceId, x: p.x, y: p.y, w: p.w, h: p.h, config: p.config })),
    [
      { id: 'today', x: 4, y: 0, w: 8, h: 4, config: { compact: true } },
      { id: 'unread', x: 8, y: 4, w: 4, h: 3, config: undefined },
    ],
  );
  assert.deepEqual(sanitized!.responsiveLayouts?.md?.map((e) => e.i), ['today', 'unread']);

  // If a saved layout contained ONLY retired widgets, fall back to default (null) rather than an empty canvas
  const onlyRetired: DashboardLayout = {
    version: 2,
    placements: [{ instanceId: 'pinned-1', widgetId: 'deft.pinned', x: 0, y: 0, w: 4, h: 3 }],
  };
  assert.equal(sanitizeSavedLayout(onlyRetired, (id) => Boolean(getWidget(id))), null);
});

test('2b: dashboard distinguishes core/insights error states from empty or forever-loading states', () => {
  assert.equal(heroLedeState(null, null), 'error', 'null core must never show clear-slate empty copy');
  assert.equal(heroLedeState(null, 'Network error'), 'error');
  assert.equal(heroLedeState(makeCore(), '500 Internal'), 'error');
  assert.equal(heroLedeState(makeCore(), null), 'empty');
  assert.equal(heroLedeState(makeCore({ overdue: [makeTask()] }), null), 'summary');

  const pageSrc = readDashboardFile('page.tsx');
  assert.match(pageSrc, /coreError/, 'page.tsx must read coreError');
  assert.match(pageSrc, /refreshCore/, 'page.tsx must wire Retry via refreshCore');
  const insightsSrc = readDashboardFile('widgets/insights.tsx');
  assert.match(insightsSrc, /insightsError|insightsLoading/, 'insights widget must distinguish error from loading');
});

test('2c: WidgetErrorBoundary isolates crashes without hiding healthy children, and Team normalizes 1:1 prep sections & names', () => {
  // Healthy child renders normally through WidgetErrorBoundary
  const healthyHtml = renderToStaticMarkup(
    createElement(WidgetErrorBoundary, null, createElement('p', null, 'Healthy widget body')),
  );
  assert.match(healthyHtml, /Healthy widget body/);
  assert.doesNotMatch(healthyHtml, /This widget couldn/);

  // Derived error state renders isolated fallback copy
  assert.deepEqual(WidgetErrorBoundary.getDerivedStateFromError(), { hasError: true });
  const boundary = new WidgetErrorBoundary({ children: createElement('p', null, 'Never shown') });
  boundary.state = WidgetErrorBoundary.getDerivedStateFromError();
  const fallbackHtml = renderToStaticMarkup(boundary.render() as ReactElement);
  assert.match(fallbackHtml, /This widget couldn['’]t load/);

  // 1:1 prep normalization never throws on strings, numbers, nulls, or mixed arrays
  assert.deepEqual(normalizePrepList('Shipped v1'), ['Shipped v1']);
  assert.deepEqual(normalizePrepList('   '), []);
  assert.deepEqual(normalizePrepList(['Win A', 42, null, '  Win B  ', '', { nested: true }]), ['Win A', 'Win B']);
  assert.deepEqual(normalizePrepList(null), []);
  assert.deepEqual(normalizePrepList({ foo: 'bar' }), []);
  assert.deepEqual(normalizePrepList(123), []);

  // Report real name resolution prefers report_name, then prep_content, then health card match
  assert.equal(resolvePrepReportName({ report_id: 'u1', report_name: 'Priya Nair' }), 'Priya Nair');
  assert.equal(
    resolvePrepReportName({ report_id: 'u1', report_name: 'Team member', prep_content: { reportName: 'Asha' } }),
    'Asha',
  );
  assert.equal(
    resolvePrepReportName({ report_id: 'u2', report_name: null, prep_content: {} }, [{ userId: 'u2', name: 'Devon' }]),
    'Devon',
  );
  assert.equal(resolvePrepReportName({ report_id: 'u3', report_name: null, prep_content: {} }, []), 'Team member');

  const shellSrc = readDashboardFile('grid/widget-shell.tsx');
  assert.match(shellSrc, /getDerivedStateFromError/, 'WidgetShell must define an ErrorBoundary');
  assert.match(shellSrc, /This widget couldn['’]t load/, 'ErrorBoundary fallback text must be present');

  const teamSrc = readDashboardFile('widgets/team.tsx');
  assert.doesNotMatch(teamSrc, /prep_content\.wins\.map\(/, 'team.tsx must normalize wins before mapping');
  assert.doesNotMatch(teamSrc, /prep_content\.currentFocus\.map\(/, 'team.tsx must normalize currentFocus before mapping');
  assert.doesNotMatch(teamSrc, /prep_content\.concerns\.map\(/, 'team.tsx must normalize concerns before mapping');
  assert.doesNotMatch(teamSrc, /prep_content\.talkingPoints\.map\(/, 'team.tsx must normalize talkingPoints before mapping');
});

test('2d + 2e: dashboard links land on working routes, nudges are honest, and guests do not see Standup', () => {
  assert.equal(isGuestRole('guest'), true);
  assert.equal(isGuestRole('member'), false);

  const busyCore = makeCore({
    overdue: [makeTask({ id: 't-over' })],
    my_work: [makeTask({ id: 't-rev', status: 'in_review' })],
    unread_spaces: [{ space_id: 'sp-1', space_name: 'general', space_type: 'channel', unread_count: 15, last_message: 'hi', last_message_by: 'Sam', last_message_at: '2026-12-05T00:00:00Z' }],
    projects: [{ id: 'p-1', name: 'Launch', prefix: 'LCH', color: null, total_tasks: 10, done_tasks: 9, my_tasks: 2 }],
  });

  const memberNudges = buildDashboardNudges(busyCore, { isGuest: false });
  assert.ok(memberNudges.some((n) => n.kind === 'standup'), 'members see standup action nudge when no standup exists');
  const reviewNudge = memberNudges.find((n) => n.id === 'review');
  assert.ok(reviewNudge && reviewNudge.kind === 'link');
  assert.equal(reviewNudge.href, '/tasks?view=my&status=in_review');
  const lateNudge = memberNudges.find((n) => n.id === 'overdue');
  assert.ok(lateNudge && lateNudge.kind === 'link');
  assert.deepEqual([lateNudge.label, lateNudge.href], ['1 overdue task', '/tasks?view=my&dueDate=overdue']);
  for (const nudge of memberNudges) {
    if (nudge.kind === 'link' && nudge.href === '/chat') {
      assert.match(nudge.detail, /Open chat/, `chat nudge ${nudge.id} must honestly say Open chat`);
      assert.doesNotMatch(nudge.detail, /Draft|Summarize|Short digest/i);
    }
  }

  const guestNudges = buildDashboardNudges(busyCore, { isGuest: true });
  assert.equal(guestNudges.some((n) => n.kind === 'standup'), false, 'guests must not see standup nudge');

  const pageSrc = readDashboardFile('page.tsx');
  assert.doesNotMatch(pageSrc, /\/tasks\?filter=overdue/, 'Hero overdue link must not use broken ?filter=overdue');
  assert.match(pageSrc, /\/tasks\?view=my&dueDate=overdue/, 'Hero overdue link must use /tasks?view=my&dueDate=overdue');
  assert.match(pageSrc, /\/tasks\?new=1/, 'Hero New task must link to /tasks?new=1');
  assert.doesNotMatch(pageSrc, /doneThisWeek/, 'Unreachable doneThisWeek clause must be removed');
  assert.match(pageSrc, /isGuestRole/, 'Hero/Standup must gate Standup UI for guests');
  assert.match(pageSrc, /status === 403/, 'Standup modal must handle 403 without retry loop');

  const nudgesSrc = readDashboardFile('widgets/agent-suggestions.tsx');
  assert.doesNotMatch(nudgesSrc, /\/tasks\?filter=in_review/, 'Nudges in-review link must not use broken ?filter=in_review');
  assert.doesNotMatch(nudgesSrc, /href:\s*['"]#standup['"]/, 'Nudges must not use dead #standup href');
  assert.doesNotMatch(nudgesSrc, /Draft a nudge|Short digest/, 'Nudges opening chat must not promise unimplemented drafts/digests');

  const unreadSrc = readDashboardFile('widgets/unread.tsx');
  assert.match(unreadSrc, /\/chat\?space=/, 'Unread rows must deep-link to /chat?space=<id>');

  const agentSrc = readDashboardFile('widgets/agent.tsx');
  assert.doesNotMatch(agentSrc, /<a\s+href="\/inbox"/, 'Agent widget must use Next Link instead of raw <a> for /inbox');
  assert.match(agentSrc, /<Link\s+href="\/inbox/, 'Agent widget must link to /inbox via Next Link');
});

test('nudges count the tasks the opened list holds, and a late subtask opens itself', () => {
  const part = { ...makeTask({ id: 't-part', number: 8 }), is_subtask: true };
  const review = { ...makeTask({ id: 't-review', status: 'in_review' }), is_subtask: true };
  const late = (core: Partial<DashboardCore>) => buildDashboardNudges(makeCore(core), { isGuest: true })
    .map((nudge) => (nudge.kind === 'link' ? [nudge.label, nudge.href] : [nudge.label]));
  assert.deepEqual(late({ overdue: [makeTask({ id: 'a' }), part] }), [['1 overdue task', '/tasks?view=my&dueDate=overdue']]);
  assert.deepEqual(late({ overdue: [part] }), [['1 overdue subtask', '/tasks?task=ENG-8']]);
  assert.deepEqual(late({ my_work: [review] }), []);
});

test('2g: My work includes backlog alongside todo, in_progress, and in_review', () => {
  const buckets = bucketMyWorkTasks([
    makeTask({ id: 'b1', status: 'backlog' }),
    makeTask({ id: 't1', status: 'todo' }),
    makeTask({ id: 'p1', status: 'in_progress' }),
    makeTask({ id: 'r1', status: 'in_review' }),
    makeTask({ id: 'b1', status: 'backlog' }), // duplicate deduped
  ]);
  assert.deepEqual(buckets.backlog.map((t) => t.id), ['b1']);
  assert.deepEqual(buckets.todo.map((t) => t.id), ['t1']);
  assert.deepEqual(buckets.in_progress.map((t) => t.id), ['p1']);
  assert.deepEqual(buckets.in_review.map((t) => t.id), ['r1']);

  const myWorkSrc = readDashboardFile('widgets/my-work.tsx');
  assert.match(myWorkSrc, /backlog/, 'My work widget must include backlog tasks');
});

test('2h + 2i + 2j + 2k + 2l + 2m: Calendar notes/date heading, Team timestamp, copy, Starter cards, free-slot placement, Links tiles', () => {
  // 2h: Calendar date heading never shifts backward on YYYY-MM-DD keys, and distinguishes loading from empty
  assert.equal(formatCalendarDayHeading('2026-12-05'), 'Saturday, Dec 5');
  const calendarSrc = readDashboardFile('widgets/calendar.tsx');
  assert.match(calendarSrc, /selectedBucket\.notes\.map\(/, 'Calendar widget must render selectedBucket.notes');
  assert.match(calendarSrc, /calLoading/, 'Calendar widget must track loading state distinct from empty');
  assert.match(calendarSrc, /Loading calendar/, 'Calendar widget must surface loading feedback');

  // 2i: Team timestamp & legend
  const teamSrc = readDashboardFile('widgets/team.tsx');
  assert.match(teamSrc, /As of|as of/i, 'Team widget must show snapshot timestamp');

  // 2j: agentActivityCopy never renders undefined/null/empty quotes on redacted params
  for (const action of ['wiki_write', 'create_task', 'task_create', 'update_task_status', 'assign_task', 'post_message', 'add_knowledge']) {
    for (const state of [
      { approval_status: 'pending', executed_at: null, error: null },
      { approval_status: 'approved', executed_at: '2026-12-05T00:00:00Z', error: null },
      { approval_status: 'approved', executed_at: '2026-12-05T00:00:00Z', error: 'boom' },
      { approval_status: 'rejected', executed_at: null, error: null },
    ]) {
      const copy = agentActivityCopy({ action, params: {}, ...state });
      assert.doesNotMatch(copy, /\bundefined\b/i, `${action} (${state.approval_status}) printed undefined: ${copy}`);
      assert.doesNotMatch(copy, /\bnull\b/i, `${action} (${state.approval_status}) printed null: ${copy}`);
      assert.ok(!copy.includes('“”'), `${action} (${state.approval_status}) printed empty quotes: ${copy}`);
      assert.ok(!copy.includes('#undefined'), `${action} (${state.approval_status}) printed #undefined: ${copy}`);
    }
  }
  assert.equal(formatAttentionTitle({ title: 'Defty needs approval: wiki_write' }), 'Defty needs approval: Wiki update');
  assert.equal(formatAttentionTitle({ title: 'Ops Bot action failed: post_message' }), 'Ops Bot action failed: Post message');
  assert.equal(formatAttentionTitle({ title: 'Ship launch checklist' }), 'Ship launch checklist');

  const reviewSrc = readDashboardFile('widgets/review.tsx');
  assert.doesNotMatch(reviewSrc, /waiting on you/i, 'Review widget must describe your tasks in review, not waiting on you');

  // 2k: Starter cards only on genuinely new single-member workspaces without projects
  assert.equal(shouldShowStarterCards({ loaded: true, onboardingCompleted: false, projectCount: 0, humanMemberCount: 1, role: 'owner' }), true);
  assert.equal(shouldShowStarterCards({ loaded: true, onboardingCompleted: false, projectCount: 1, humanMemberCount: 1, role: 'owner' }), false);
  assert.equal(shouldShowStarterCards({ loaded: true, onboardingCompleted: false, projectCount: 0, humanMemberCount: 2, role: 'owner' }), false);
  assert.equal(shouldShowStarterCards({ loaded: true, onboardingCompleted: true, projectCount: 0, humanMemberCount: 1, role: 'owner' }), false);
  assert.equal(shouldShowStarterCards({ loaded: true, onboardingCompleted: false, projectCount: 0, humanMemberCount: 1, role: 'guest' }), false);
  assert.equal(shouldShowStarterCards({ loaded: false, onboardingCompleted: false, projectCount: 0, humanMemberCount: 1, role: 'owner' }), false);

  const starterSrc = readDashboardFile('starter-cards.tsx');
  assert.doesNotMatch(starterSrc, /Self-hosted/i, 'Starter cards must remove Self-hosted wording');
  assert.doesNotMatch(starterSrc, /\/tasks\?new=project/, 'Starter cards must not link to dead /tasks?new=project');

  // 2l: findFirstFreeSlot finds the first gap before falling back to bottom
  assert.deepEqual(
    findFirstFreeSlot(
      [
        { x: 0, y: 0, w: 8, h: 4 },
        { x: 0, y: 4, w: 12, h: 4 },
      ],
      { w: 4, h: 4 },
      12,
    ),
    { x: 8, y: 0 },
  );
  assert.deepEqual(
    findFirstFreeSlot(
      [{ x: 0, y: 0, w: 12, h: 4 }],
      { w: 4, h: 3 },
      12,
    ),
    { x: 0, y: 4 },
  );

  // 2m: Links widget letter tiles and no Google favicon service
  assert.equal(linkTileLetter('Docs', 'https://docs.example.com'), 'D');
  assert.equal(linkTileLetter('   ', 'https://www.linear.app/team'), 'L');
  const linksSrc = readDashboardFile('widgets/links.tsx');
  assert.doesNotMatch(linksSrc, /google\.com\/s2\/favicons/, 'Links widget must not send domains to Google favicon service');
});
