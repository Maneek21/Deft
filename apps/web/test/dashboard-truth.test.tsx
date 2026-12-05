import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agentActivityCopy } from '../src/lib/agent-activity-copy';
import { registerBuiltInWidgets } from '../src/app/(app)/dashboard/widgets/index';
import { getWidget } from '../src/app/(app)/dashboard/lib/registry';

const dashboardDir = path.resolve(import.meta.dirname, '../src/app/(app)/dashboard');
const readDashboardFile = (rel: string) => fs.readFileSync(path.join(dashboardDir, rel), 'utf8');

test('2a: Pinned and Mentions placeholder widgets are not registered', () => {
  registerBuiltInWidgets();
  assert.equal(getWidget('deft.pinned'), undefined, 'deft.pinned must be unregistered');
  assert.equal(getWidget('deft.mentions'), undefined, 'deft.mentions must be unregistered');
  assert.ok(getWidget('deft.today'), 'core widgets remain registered');
});

test('2j: agentActivityCopy never renders "undefined" or empty quotes when params are redacted/empty', () => {
  const actions = [
    'wiki_write',
    'create_task',
    'task_create',
    'update_task_status',
    'assign_task',
    'post_message',
    'add_knowledge',
  ];
  for (const action of actions) {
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
});

test('2b: dashboard distinguishes core/insights error states from empty or forever-loading states', () => {
  const pageSrc = readDashboardFile('page.tsx');
  assert.match(pageSrc, /coreError/, 'page.tsx must read coreError');
  assert.match(pageSrc, /refreshCore/, 'page.tsx must wire Retry via refreshCore');
  const insightsSrc = readDashboardFile('widgets/insights.tsx');
  assert.match(insightsSrc, /insightsError|insightsLoading/, 'insights widget must distinguish error from loading');
});

test('2c: WidgetShell wraps widgets in an ErrorBoundary and Team normalizes 1:1 prep sections', () => {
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
  const pageSrc = readDashboardFile('page.tsx');
  assert.doesNotMatch(pageSrc, /\/tasks\?filter=overdue/, 'Hero overdue link must not use broken ?filter=overdue');
  assert.match(pageSrc, /\/tasks\?view=my&dueDate=overdue/, 'Hero overdue link must use /tasks?view=my&dueDate=overdue');
  assert.match(pageSrc, /\/tasks\?new=1/, 'Hero New task must link to /tasks?new=1');
  assert.doesNotMatch(pageSrc, /doneThisWeek/, 'Unreachable doneThisWeek clause must be removed');
  assert.match(pageSrc, /guest/, 'Hero/Standup must gate Standup UI for guests');

  const nudgesSrc = readDashboardFile('widgets/agent-suggestions.tsx');
  assert.doesNotMatch(nudgesSrc, /\/tasks\?filter=in_review/, 'Nudges in-review link must not use broken ?filter=in_review');
  assert.match(nudgesSrc, /\/tasks\?view=my&status=in_review/, 'Nudges in-review link must use /tasks?view=my&status=in_review');
  assert.doesNotMatch(nudgesSrc, /href:\s*['"]#standup['"]/, 'Nudges must not use dead #standup href');
  assert.doesNotMatch(nudgesSrc, /Draft a nudge|Short digest/, 'Nudges opening chat must not promise unimplemented drafts/digests');
  assert.match(nudgesSrc, /Open chat/, 'Chat-opening nudges must honestly say Open chat');

  const unreadSrc = readDashboardFile('widgets/unread.tsx');
  assert.match(unreadSrc, /\/chat\?space=/, 'Unread rows must deep-link to /chat?space=<id>');

  const agentSrc = readDashboardFile('widgets/agent.tsx');
  assert.doesNotMatch(agentSrc, /<a\s+href="\/inbox"/, 'Agent widget must use Next Link instead of raw <a> for /inbox');
  assert.match(agentSrc, /<Link\s+href="\/inbox/, 'Agent widget must link to /inbox via Next Link');
});

test('2g + 2h + 2i + 2j + 2k + 2m: My work backlog, Calendar notes, Team legend/timestamp, Review copy, Starter cards, Links tiles', () => {
  const myWorkSrc = readDashboardFile('widgets/my-work.tsx');
  assert.match(myWorkSrc, /backlog/, 'My work widget must include backlog tasks');

  const calendarSrc = readDashboardFile('widgets/calendar.tsx');
  assert.match(calendarSrc, /selectedBucket\.notes\.map\(/, 'Calendar widget must render selectedBucket.notes');

  const teamSrc = readDashboardFile('widgets/team.tsx');
  assert.match(teamSrc, /As of|as of/i, 'Team widget must show snapshot timestamp');

  const reviewSrc = readDashboardFile('widgets/review.tsx');
  assert.doesNotMatch(reviewSrc, /waiting on you/i, 'Review widget must describe your tasks in review, not waiting on you');

  const starterSrc = readDashboardFile('starter-cards.tsx');
  assert.doesNotMatch(starterSrc, /Self-hosted/i, 'Starter cards must remove Self-hosted wording');
  assert.doesNotMatch(starterSrc, /\/tasks\?new=project/, 'Starter cards must not link to dead /tasks?new=project');

  const linksSrc = readDashboardFile('widgets/links.tsx');
  assert.doesNotMatch(linksSrc, /google\.com\/s2\/favicons/, 'Links widget must not send domains to Google favicon service');
});
