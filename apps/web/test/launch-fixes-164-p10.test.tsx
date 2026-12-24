/**
 * Release 164, package P10: web fixes 004, 005, 011, 015, 016, 021 (page),
 * 022, 026, 031, 032 and 035. Copy must be true for both hosted and
 * self-hosted Deft; apps/web has no hosted flag.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const apiSource = (path: string) => readFileSync(new URL(`../../api/src/${path}`, import.meta.url), 'utf8');

test('004: a reminder card shows the reminder text the API sends (message)', async () => {
  const { ReminderCard } = await import('../src/components/reminder-card');
  const html = renderToStaticMarkup(
    <ReminderCard
      reminder={{ id: 'r1', message: 'Call the bank about the invoice', remind_at: '2030-01-01T10:00:00.000Z', source_message_id: null }}
      onDelete={() => undefined}
    />,
  );
  assert.match(html, /Call the bank about the invoice/);
  assert.doesNotMatch(source('app/(app)/reminders/page.tsx'), /reminder\.content/);
});

test('004: the Reminders page says when reminders could not be loaded', () => {
  const page = source('app/(app)/reminders/page.tsx');
  assert.match(page, /Couldn.t load your reminders/);
});

test('005: sign-in recovery, signup and settings copy never call the workspace self-hosted', () => {
  for (const path of ['app/forgot-password/page.tsx', 'components/ask-admin-for-link.tsx', 'app/signup/page.tsx', 'app/(app)/settings/page.tsx', 'lib/settings-navigation.ts']) {
    const text = source(path).split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*|\{\/\*)/.test(line.trim())).join('\n');
    assert.doesNotMatch(text, /self-hosted Deft|Self-hosted Deft|self-hosted source/i, path);
  }
  assert.match(source('components/ask-admin-for-link.tsx'), /Deft doesn.t send password emails/);
});

test('011: the Skills page has no link to a page that does not exist and no retired import hint', () => {
  const page = source('app/(app)/skills/page.tsx');
  assert.doesNotMatch(page, /\/skills\/new/);
  assert.doesNotMatch(page, /Import one with a URL/);
});

test('015: Inbox previews show mentions as @Name, not raw tokens', async () => {
  const { attentionPreview } = await import('../src/lib/attention-preview');
  assert.equal(attentionPreview('Update for <@71ddeaf2-4077|Teammate> on **launch**'), 'Update for @Teammate on launch');
  assert.equal(attentionPreview('[Plan](https://x.test) <@u1|Riya Shah>'), 'Plan @Riya Shah');
  const row = source('components/inbox-row.tsx');
  assert.match(row, /stripHtml\(item\.body\)/);
});

test('016: an approvals link opens Needs you and points at the action', async () => {
  const { inboxTabFromQuery, deepLinkedApprovalState } = await import('../src/lib/inbox-deep-link');
  assert.equal(inboxTabFromQuery({ lane: null, tab: 'approvals' }), 'needs_you');
  assert.equal(inboxTabFromQuery({ lane: null, tab: 'captures' }), 'needs_you');
  assert.equal(inboxTabFromQuery({ lane: 'updates', tab: null }), 'updates');
  assert.equal(inboxTabFromQuery({ lane: null, tab: 'activity' }), 'activity');
  assert.equal(inboxTabFromQuery({ lane: null, tab: null }), 'needs_you');

  assert.equal(deepLinkedApprovalState({ actionId: null, approvalIds: ['a'], loading: false, hasMore: false }), 'none');
  assert.equal(deepLinkedApprovalState({ actionId: 'a', approvalIds: [], loading: true, hasMore: false }), 'pending');
  assert.equal(deepLinkedApprovalState({ actionId: 'a', approvalIds: ['b', 'a'], loading: false, hasMore: false }), 'found');
  assert.equal(deepLinkedApprovalState({ actionId: 'a', approvalIds: ['b'], loading: false, hasMore: true }), 'pending');
  assert.equal(deepLinkedApprovalState({ actionId: 'a', approvalIds: ['b'], loading: false, hasMore: false }), 'missing');
  assert.equal(deepLinkedApprovalState({ actionId: 'a', approvalIds: ['b'], loading: false, hasMore: true, failed: true }), 'failed');

  const page = source('app/(app)/inbox/page.tsx');
  assert.match(page, /scrollIntoView/);
  assert.match(page, /closed or is no longer available/);
});

test('021: a calendar date in the URL is that local day, not UTC midnight', async () => {
  const { parseCalendarDateParam } = await import('../src/lib/calendar');
  const date = parseCalendarDateParam('2026-12-10')!;
  assert.equal(date.getFullYear(), 2026);
  assert.equal(date.getMonth(), 11);
  assert.equal(date.getDate(), 10);
  assert.equal(date.getHours(), 0);
  assert.equal(parseCalendarDateParam('2026-02-30'), null);
  assert.equal(parseCalendarDateParam('nonsense'), null);
  assert.equal(parseCalendarDateParam(null), null);
  const page = source('app/(app)/calendar/page.tsx');
  assert.match(page, /parseCalendarDateParam/);
  assert.match(page, /Couldn.t load the calendar/);
});

test('021: My Tasks asks for "today" in the browser timezone', async () => {
  const { taskTableParams } = await import('../src/lib/task-table-query');
  const { getUserTimezone } = await import('../src/lib/time');
  const filters = { assigneeIds: [], priorities: [], status: [], labels: [], dueDate: 'today' as const, dateFrom: null, dateTo: null, projectId: null };
  const params = taskTableParams({ mine: true, projectId: null, filters, layout: { sort: [], groupBy: null } });
  assert.equal(params.get('due'), 'today');
  assert.equal(params.get('tz'), getUserTimezone());
  const page = source('app/(app)/tasks/page.tsx');
  assert.match(page, /const params = taskTableParams\(/, 'the table asks with it');
  assert.match(page, /\/api\/tasks\/table\?\$\{params\}/);
});

test('022: /setup sends people to the dashboard instead of a wizard with a dead invite button', () => {
  const page = source('app/setup/page.tsx');
  assert.match(page, /redirect\('\/dashboard'\)/);
  assert.doesNotMatch(page, /Send Invites/);
});

test('026: a long unbroken task title wraps inside its card', () => {
  const card = source('components/task-card-unified.tsx');
  const title = card.slice(card.indexOf('{/* Title */}'), card.indexOf('{task.title}'));
  assert.match(title, /\[overflow-wrap:anywhere\]/);
});

test('031: project recovery copy promises no purge', () => {
  const page = source('app/(app)/settings/projects/page.tsx');
  assert.doesNotMatch(page, /purged/i);
  assert.doesNotMatch(page, /recoverable for one week/);
});

test('032: the phone board opens on a column that has tasks', async () => {
  const { pickMobileColumn } = await import('../src/lib/task-board-mobile');
  const columns = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'];
  assert.equal(pickMobileColumn(columns, { backlog: 3 }), 'backlog');
  assert.equal(pickMobileColumn(columns, { backlog: 3, todo: 1 }), 'backlog');
  assert.equal(pickMobileColumn(columns, { backlog: 3, in_progress: 2 }), 'in_progress', 'work in progress comes first');
  assert.equal(pickMobileColumn(columns, { done: 4, todo: 1 }), 'todo', 'open work before finished work');
  assert.equal(pickMobileColumn(columns, { done: 4 }), 'done');
  assert.equal(pickMobileColumn(columns, {}), 'in_progress');
  assert.equal(pickMobileColumn(['lead', 'won'], {}), 'lead');
});

test('035: welcome teaches @defty, sign-in sends no one to an inbox, People has a page heading', () => {
  const welcome = source('app/welcome/page.tsx');
  assert.doesNotMatch(welcome, /@deft(?!y)/);
  assert.match(welcome, /@defty/);
  assert.doesNotMatch(apiSource('routes/auth.ts'), /Check your inbox/);
  assert.match(source('app/(app)/settings/members/page.tsx'), /<h1[^>]*>People<\/h1>/);
});
