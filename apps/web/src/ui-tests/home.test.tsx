// Home opens with the date and what needs the person today, on white cards, and says when something could not load (170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom';
import * as icons from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PersonAvatar } from '@/components/person-avatar';
import { StatusMark } from '@/components/status-mark';
import { RecordKey } from '@/components/record-key';
import * as shared from '@/app/(app)/dashboard/lib/shared';
import * as approvalAction from '@/lib/approval-action';
import * as headerSlot from '@/app/(app)/dashboard/lib/header-slot';
import * as keptFocus from '@/app/(app)/dashboard/lib/use-kept-focus';
import * as helpers from '@/app/(app)/dashboard/lib/dashboard-helpers';
import { ownNarrowHeight } from '@/app/(app)/dashboard/grid/responsive-layout';
import { AttentionChips } from '@/app/(app)/dashboard/attention-chips';
import { WidgetShell, needsKeyboardScroll } from '@/app/(app)/dashboard/grid/widget-shell';
import { buildDefaultLayout } from '@/app/(app)/dashboard/grid/default-layout';
import * as presentation from '@/lib/agent-action-presentation';
import * as time from '@/lib/time';
import * as dueDate from '@/lib/due-date';
import * as taskSurfaceUrl from '@/lib/task-surface-url';
import { attentionPreview } from '@/lib/attention-preview';
import * as loadError from '@/lib/load-error';
import * as pausedNotice from '@/lib/paused-notice';

const html = (element: React.ReactElement) => renderToStaticMarkup(element);
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Loads a file of src with every import answered by `modules`: an import the test does not know fails it. */
function load(file: string, modules: Record<string, unknown>): Record<string, any> {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const known: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': icons,
    'next/link': { __esModule: true, default: 'a' },
    ...modules,
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(code, {
    exports,
    require: (id: string) => {
      assert.ok(id in known, `the test knows the import ${id} of ${file}`);
      return known[id];
    },
  });
  return exports;
}

const task = (id: string, priority: 'p0' | 'p1' | 'p2' | 'p3' = 'p1', status = 'todo') => ({
  id, title: `Task ${id}`, status, priority, number: 4, project_prefix: 'FEST', project_name: 'Fest', due_date: '2026-12-10',
});

const core = (over: Record<string, unknown> = {}) => ({
  greeting: 'Good morning', standup: null, due_today: [], due_this_week: [], overdue: [], in_progress: [], my_work: [],
  unread_spaces: [], recent_activity: [], projects: [], attention: [], ...over,
});

type Approvals = { count: number; isLoading: boolean; failed: boolean; retry: () => void; denied?: boolean; ids?: string[] | null };
const approvals = (over: Partial<Approvals> = {}): Approvals => ({ count: 0, isLoading: false, failed: false, retry: () => {}, ...over });

// ───── the page ─────

const marker = (name: string) => {
  const Stub = () => React.createElement('div', { 'data-stub': name });
  Stub.displayName = name;
  return Stub;
};

function home({ role = 'member', data = core() as ReturnType<typeof core> | null, queue = approvals(), placements = [] as { widgetId: string }[], badge = 0, badgeKnown = true, laneOpen = 0 as number | null, laneFailed = false, chatCounts = undefined as Map<string, number> | undefined, unreadLoaded = undefined as boolean | undefined, activity = {} as Record<string, unknown> } = {}) {
  const state = {
    loading: false, core: data, coreError: null, refreshCore: async () => {}, setStandup: () => {}, setStandupHandler: () => {},
    agentActivity: [], agentLoading: false, agentError: null, agentBehind: false, ...activity,
    widgetContext: { user: { id: 'u1', name: 'Ines Okafor', role }, api: {} },
  };
  const page = load('app/(app)/dashboard/page.tsx', {
    '@/lib/auth-context': { useAuth: () => ({ user: state.widgetContext.user }) },
    // The Chat badge's own per-space counts (the layout's), here those of the dashboard's list.
    '@/lib/chat-context': { useChatContext: () => ({ openDmWith: () => {}, unreadCountsLoaded: unreadLoaded, unreadCounts: chatCounts ?? new Map(((data as { unread_spaces?: { space_id: string; unread_count: number }[] } | null)?.unread_spaces ?? []).map((u) => [u.space_id, u.unread_count])) }) },
    '@/components/confirm-email': { ConfirmEmailLine: marker('confirm-email') },
    '@/components/ai-provider-banner': { AIProviderBanner: marker('ai-banner') },
    '@/components/confirm-dialog': { __esModule: true, default: marker('confirm') },
    '@/lib/sanitize': { sanitizeHtml: (value: string) => value },
    '@/lib/time': time,
    '@/lib/api': { api: {} },
    '@/lib/quick-actions': { openDeftyDmOutcome: async () => 'opened', deftyOpenProblem: () => null },
    './lib/data-provider': { DashboardDataProvider: ({ children }: { children: React.ReactNode }) => children, useDashboardData: () => state },
    './grid/dashboard-grid': { DashboardGrid: marker('grid') },
    './grid/add-widget-drawer': { AddWidgetDrawer: marker('drawer') },
    './lib/use-layout-storage': { useLayoutStorage: () => ({ layout: { version: 2, placements }, setLayout: () => {}, reset: () => {} }) },
    './lib/use-dialog-a11y': { useDialogA11y: () => {} },
    './lib/standup-html': { standupHtml: (value: string) => value },
    './lib/registry': { getWidget: () => undefined },
    './lib/dashboard-helpers': helpers,
    '@/hooks/use-pending-approvals': { usePendingApprovals: () => queue },
    '@/hooks/use-inbox-count': { useInboxCount: () => ({ count: badge, known: badgeKnown, open: laneOpen, openFailed: laneOpen === null && laneFailed }) },
    './widgets': { registerBuiltInWidgets: () => {} },
    './widgets/needs-you': { NeedsYouCard: marker('needs-you-card') },
    './starter-cards': { StarterCards: marker('starter'), DEFTY_OPEN_ERROR: 'Could not open a chat with Defty. Try again.' },
  });
  return html(React.createElement(page.default));
}

/** The opening tag and the text of the button or link that reads `label`. */
function control(markup: string, label: string): string {
  const found = [...markup.matchAll(/<(a|button)\b[^>]*>(?:(?!<\/\1>)[^])*<\/\1>/g)].map((match) => match[0]);
  const hit = found.find((candidate) => [...candidate.matchAll(/>([^<]+)</g)].some((text) => text[1]!.trim() === label));
  assert.ok(hit, `a control reads ${label}`);
  return hit;
}

test('Home opens with the date as its title, and greets nobody', () => {
  const markup = home();
  const title = markup.match(/<h1 class="([^"]*)"[^>]*>([^<]*)<\/h1>/);
  assert.ok(title, 'the page has one title');
  assert.match(title[1]!, /(^| )deft-page-title( |$)/);
  assert.equal(title[2], time.formatFullDateLong(new Date()));
  assert.doesNotMatch(markup, /Good (morning|afternoon|evening)|Still up|Hello|Ines/);
});

/** The sentence under the date: its markup, and its words as read. */
function sentence(options: Parameters<typeof home>[0]) {
  const lede = /<p class="lede"[^>]*>([^]*?)<\/p>/.exec(home(options))![1]!;
  const words = [...`>${lede}<`.matchAll(/>([^<]*)</g)].map((match) => match[1]).join('').replace(/\s+/g, ' ').trim();
  return { lede, words };
}
const unread = [{ space_id: 's', unread_count: 22 }];
const waiting = (count: number) => approvals({ count });

test('the sentence starts with what needs the person, then what is overdue, then unread, with their links', () => {
  const { lede, words } = sentence({ data: core({ overdue: [task('a')], unread_spaces: unread }), queue: waiting(3) });
  assert.equal(words, '3 things need you. One task is overdue. Across the workspace, 22 unread messages across 1 space.');
  assert.match(lede, /href="\/inbox\?tab=approvals"[^>]*>3 things need you\.<\/a>/);
  assert.match(lede, /href="\/tasks\?view=my&amp;dueDate=overdue"/);
  assert.match(lede, /href="\/chat"/);
  assert.doesNotMatch(lede, /var\(--status-|var\(--accent\)|font-size:22px/);
});

test('the sentence names only what is there, never a nought', () => {
  const part = { ...task('p'), is_subtask: true };
  assert.equal(sentence({ data: core({ overdue: [task('a'), part] }) }).words, 'One task is overdue. One subtask is overdue.');
  assert.doesNotMatch(sentence({ data: core({ overdue: [part] }) }).lede, /dueDate=overdue/, 'the list it would open holds no subtasks');
  const data = core({ overdue: [task('a'), task('b')], due_today: [task('c')], in_progress: [task('d'), task('e'), task('f')] });
  assert.equal(sentence({ data, queue: waiting(1) }).words, 'One thing needs you. 2 tasks are overdue. One task is due today. 3 tasks are in progress.');
  assert.equal(sentence({ data: core({ due_today: [task('a'), task('b')] }) }).words, '2 tasks are due today.');
  assert.equal(sentence({ data: core({ in_progress: [task('a')] }) }).words, 'One task is in progress.');
  assert.doesNotMatch(sentence({ data: core({ unread_spaces: unread }) }).words, /(^| )0 /);
});

test('with nothing at all it is one calm sentence, and never that while approvals could not load', () => {
  assert.equal(sentence({}).words, 'A clear slate today: nothing is waiting on you.');
  assert.doesNotMatch(home({ queue: approvals({ failed: true }) }), /nothing is waiting|clear slate/i);
});

test('Home says Notifications, never Inbox', () => {
  const agent = widget('agent', 'agentDefinition', {
    agentActivity: [{ id: 'p', action: 'post_message', params: {}, approval_status: 'pending', viewer_can_review: true, executed_at: null, created_at: '2026-12-14T08:00:00Z', error: null, agent_employee_id: null }],
    agentLoading: false, agentError: null, agentEmployees: [],
  });
  const card = html(React.createElement(agent, {}));
  assert.match(card, /href="\/inbox\?tab=approvals"[^>]*>Review in Notifications<\/a>/);
  assert.doesNotMatch(card + home() + widgetHtml(core(), approvals({ count: 1 })), />[^<]*\bInbox\b/);
});

test('one main button, then Message, Ask Defty, Standup and Customize, each with its name in view', () => {
  const markup = home();
  const main = control(markup, 'New task');
  assert.match(main, /href="\/tasks\?new=1"/);
  assert.match(main, /class="[^"]*deft-btn deft-btn-primary/);
  assert.equal([...markup.matchAll(/deft-btn-primary/g)].length, 1, 'one main button');
  assert.match(control(markup, 'Message'), /href="\/chat"/);
  for (const label of ['Message', 'Ask Defty', 'Standup']) assert.match(control(markup, label), /deft-btn-secondary/);
  const customize = control(markup, 'Customize');
  assert.match(customize, /deft-btn-ghost/);
  assert.match(customize, /aria-label="Customize dashboard"/);
  assert.doesNotMatch(markup, /class="hidden md:inline"/);
});

test('a guest has no Standup', () => {
  assert.doesNotMatch(home({ role: 'guest' }), />Standup</);
});

test('the last widget can be reached above whatever covers the bottom of the screen', () => {
  assert.match(home(), /calc\(64px \+ var\(--bottom-clear, 0px\)\)/);
});

test('a saved layout without the Needs you widget still shows what needs the person, above the grid', () => {
  const without = home({ placements: [{ widgetId: 'deft.today' }] });
  assert.match(without, /data-stub="needs-you-card"[^]*data-stub="grid"/);
  assert.doesNotMatch(home({ placements: [{ widgetId: 'deft.needs-you' }] }), /data-stub="needs-you-card"/);
});

// ───── approvals that cannot load ─────

test('a failed approvals request is an error, never a count of none', async () => {
  let fetcher!: () => Promise<unknown>;
  let reply: { ok: boolean; json: () => Promise<unknown> } = { ok: false, json: async () => ({ error: 'no' }) };
  let swr: { data?: unknown[]; error?: Error; isLoading: boolean; mutate: () => void } = { isLoading: false, mutate: () => {} };
  const hook = load('hooks/use-pending-approvals.ts', {
    swr: { __esModule: true, default: (_key: string, given: () => Promise<unknown>) => { fetcher = given; return swr; } },
    '@/lib/api': { api: { get: async () => reply } },
  });

  let retried = 0;
  swr = { data: [], error: new Error('down'), isLoading: false, mutate: () => { retried++; } };
  const failed = hook.usePendingApprovals();
  assert.equal(failed.failed, true);
  failed.retry();
  assert.equal(retried, 1);
  await assert.rejects(fetcher());

  reply = { ok: true, json: async () => ({ actions: [{ id: 'a' }] }) };
  assert.deepEqual(plain(await fetcher()), [{ id: 'a' }]);
  swr = { data: [{ id: 'a' }], isLoading: false, mutate: () => {} };
  const loaded = hook.usePendingApprovals();
  assert.equal(loaded.failed, false);
  assert.equal(loaded.count, 1);
});

// ───── Needs you ─────

type Lane = { open: number | null; failed: boolean; openFailed: boolean; paused?: boolean; retry: () => void };
const laneOf = (open: number | null, failed = false, paused = false): Lane => ({ open, failed, openFailed: open === null && failed, paused, retry: () => {} });
function needsYou(data: unknown, queue = approvals(), coreError: string | null = null, lane: Lane = laneOf(0)) {
  return load('app/(app)/dashboard/widgets/needs-you.tsx', {
    '../lib/data-provider': { useDashboardData: () => ({ core: data, coreError }) },
    '@/hooks/use-pending-approvals': { usePendingApprovals: () => queue },
    '@/hooks/use-inbox-count': { useInboxCount: () => lane },
    '@/lib/paused-notice': pausedNotice,
    '../attention-chips': { AttentionChips },
    '../lib/dashboard-helpers': helpers,
    '../lib/shared': shared,
    '../lib/use-kept-focus': keptFocus,
  });
}
const widgetHtml = (...args: Parameters<typeof needsYou>) => html(React.createElement(needsYou(...args).needsYouDefinition.Component, {}));
const cardHtml = (...args: Parameters<typeof needsYou>) => html(React.createElement(needsYou(...args).NeedsYouCard, {}));

const approvalItem = (id: string) => ({
  kind: 'agent_approval', severity: 'warning', title: 'Forge needs approval: create_task', href: '/inbox?tab=approvals',
  action_id: id, at: null,
});
const overdueItem = { kind: 'overdue_task', severity: 'critical', title: 'Task a', href: '/tasks?task=FEST-4', task_id: 'a', at: null };

test('Needs you shows an overdue task with its status, priority and the word Overdue', () => {
  const markup = widgetHtml(core({ overdue: [task('a', 'p0')], attention: [overdueItem] }));
  assert.match(markup, /href="\/tasks\?task=FEST-4"/);
  assert.match(markup, /aria-label="To Do"/);
  assert.match(markup, />P0</);
  assert.match(markup, />Overdue</);
});

test('Needs you shows who asks for approval, Defty only where the server says so, with a way to review', () => {
  const agent_activity = [{ id: 'forge', proposer: 'employee' }, { id: 'own', proposer: 'defty' }];
  // The third has no row in the recent list, so nothing proves who asked: an agent, never Defty.
  const attention = [approvalItem('forge'), approvalItem('own'), approvalItem('older')];
  const markup = widgetHtml(core({ attention, agent_activity }), approvals({ count: 3 }));
  assert.equal([...markup.matchAll(/data-avatar="agent"/g)].length, 2);
  assert.equal([...markup.matchAll(/data-avatar="defty"/g)].length, 1);
  assert.equal([...markup.matchAll(/>Review</g)].length, 3);
  assert.doesNotMatch(markup, /is waiting in|are waiting in/, 'the rows already say it');
});

test('a request a person made themselves shows that person, not an agent', () => {
  const agent_activity = [{ id: 'mine', proposer: 'user', requested_by_name: 'Ravi Lund' }];
  const markup = widgetHtml(core({ attention: [approvalItem('mine')], agent_activity }), approvals({ count: 1 }));
  assert.match(markup, /data-avatar="person"/);
  assert.doesNotMatch(markup, /data-avatar="(agent|defty)"/);
});

test('an approval older than the recent list still has a row', () => {
  const markup = widgetHtml(core(), approvals({ count: 1 }));
  assert.match(markup, /href="\/inbox\?tab=approvals"/);
  assert.match(markup, /An approval is waiting in Notifications\./);
  assert.doesNotMatch(markup, /Nothing needs you/);
});

test('when approvals cannot load it says so, with a way to try again, and never that nothing needs you', () => {
  for (const markup of [widgetHtml(core(), approvals({ failed: true })), cardHtml(core(), approvals({ failed: true }))]) {
    assert.match(markup, /role="alert"[^]*Couldn’t load approvals\./);
    assert.match(markup, />Retry</);
    assert.doesNotMatch(markup, /Nothing needs you/);
  }
});

test('with nothing waiting the widget says so and the card above a saved layout is not there', () => {
  assert.match(widgetHtml(core()), /Nothing needs you right now\./);
  assert.equal(cardHtml(core()), '');
  assert.match(cardHtml(core(), approvals({ isLoading: true })), />Needs you<\/h2>[^]*Loading…/);
  assert.match(widgetHtml(null, approvals(), 'down'), /Couldn’t load what needs you\./);
});

test('the card is a named white card, and the widget cannot be removed', () => {
  const markup = cardHtml(core({ overdue: [task('a')], attention: [overdueItem] }));
  assert.match(markup, /<section[^>]*class="[^"]*deft-soft-card/);
  assert.match(markup, /<h2[^>]*class="[^"]*deft-section-title[^"]*"[^>]*>Needs you<\/h2>/);
  const definition = needsYou(core()).needsYouDefinition;
  assert.equal(definition.id, 'deft.needs-you');
  assert.equal(definition.fixed, true);
  const grid = readFileSync(new URL('../app/(app)/dashboard/grid/dashboard-grid.tsx', import.meta.url), 'utf8');
  assert.match(grid, /onRemove && !def\.fixed/);
});

// ───── the cards ─────

test('a new layout reads Needs you, Today, Calendar, Agent, and keeps every widget Home had', () => {
  const placed = [...buildDefaultLayout(true).placements].sort((a, b) => a.y - b.y || a.x - b.x);
  assert.deepEqual(placed.slice(0, 4).map((p) => p.widgetId), ['deft.needs-you', 'deft.today', 'deft.calendar', 'deft.agent']);
  assert.deepEqual(
    placed.map((p) => p.widgetId).sort(),
    ['deft.activity', 'deft.agent', 'deft.calendar', 'deft.insights', 'deft.my-work', 'deft.needs-you', 'deft.projects', 'deft.team', 'deft.today', 'deft.unread'],
  );
  assert.ok(!buildDefaultLayout(false).placements.some((p) => p.widgetId === 'deft.team'));
  for (const a of placed) {
    for (const b of placed) {
      if (a === b) continue;
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.widgetId} and ${b.widgetId} do not overlap`);
    }
  }
  assert.ok(placed.find((p) => p.widgetId === 'deft.calendar')!.h >= 5, 'the month still fits');
});

test('a widget is a floating card with a title in sentence case', () => {
  const markup = html(<WidgetShell title="Today" href="/tasks">rows</WidgetShell>);
  assert.match(markup, /class="widget-shell[^"]*deft-soft-card/);
  assert.match(markup, /<h3[^>]*class="[^"]*deft-section-title[^"]*"[^>]*>Today<\/h3>/);
  assert.match(markup, /href="\/tasks"/);
  assert.doesNotMatch(markup, /text-transform|uppercase/);
  const editing = html(<WidgetShell title="Today" editMode onRemove={() => {}}>rows</WidgetShell>);
  assert.match(editing, /aria-label="Remove Today widget"/);
  assert.doesNotMatch(html(<WidgetShell title="Needs you" editMode>rows</WidgetShell>), /<button/);
});

test('nothing on Home is under 11px, shouted in capitals, a raw colour or a browser confirm', () => {
  const root = fileURLToPath(new URL('../app/(app)/dashboard/', import.meta.url));
  // Pinned and Mentions are not registered, so nobody sees them.
  const skipped = new Set(['pinned.tsx', 'mentions.tsx']);
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') && !skipped.has(entry.name)) {
        const source = readFileSync(file, 'utf8');
        const found = [
          ...[...source.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)].filter((match) => Number(match[1]) < 11),
          ...source.matchAll(/text-\[(?:[0-9]|10)(?:\.\d+)?px\]/g),
          ...source.matchAll(/textTransform:\s*'uppercase'|\buppercase\b/g),
          ...source.matchAll(/rgba?\(|#[0-9a-fA-F]{6}\b/g),
          ...source.matchAll(/window\.confirm\(/g),
        ];
        offenders.push(...found.map((match) => `${path.relative(root, file)}: ${match[0]}`));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test('the in-review nudge takes the review colour, not the highlight', () => {
  const nudges = helpers.buildDashboardNudges(core({ my_work: [task('r', 'p2', 'in_review')] }) as never, { isGuest: true });
  assert.equal(nudges.find((nudge) => nudge.id === 'review')!.accent, 'var(--status-review-fg)');
});

// ───── people and agents on the cards ─────

const teamWorkload = (...people: Record<string, unknown>[]) => ({
  today: '2026-12-14', yesterday: '2026-12-13', week_end: '2026-12-21',
  people: people.length ? people : [{ user_id: 'u', name: 'Ravi Lund', active: 1, overdue: 0, due_this_week: 0 }],
});

function widget(file: string, name: string, data: unknown, queue = approvals()) {
  return load(`app/(app)/dashboard/widgets/${file}.tsx`, {
    'react-dom': reactDom,
    '@/hooks/use-pending-approvals': { usePendingApprovals: () => queue },
    '../lib/header-slot': headerSlot,
    '../lib/data-provider': { useDashboardData: () => data },
    '../lib/shared': shared,
    '../lib/dashboard-helpers': helpers,
    '../lib/use-dialog-a11y': { useDialogA11y: () => {} },
    '@/lib/time': time,
    '@/lib/due-date': dueDate,
    '@/lib/task-surface-url': taskSurfaceUrl,
    '@/lib/strip-html': { stripHtml: (value: string) => value },
    '@/lib/attention-preview': { attentionPreview },
    '@/lib/agent-action-presentation': presentation,
    '@/components/person-avatar': { PersonAvatar },
    '@/components/status-mark': { StatusMark },
    '@/components/record-key': { RecordKey },
    '@/components/action-receipt': { ActionReceipt: ({ action }: { action: { id: string } }) => React.createElement('div', { 'data-receipt': action.id }) },
    '@/lib/approval-action': approvalAction,
  })[name].Component as React.ComponentType<Record<string, unknown>>;
}

test('a person on a card is their round avatar, silent beside the written name', () => {
  const unread = widget('unread', 'unreadDefinition', {
    core: core({ unread_spaces: [{ space_id: 's', space_name: 'Ravi Lund', space_type: 'dm', unread_count: 2, last_message: null }] }),
    coreError: null,
  });
  const activity = widget('activity', 'activityDefinition', {
    core: core({ recent_activity: [{ id: '1', action: 'created', user_name: 'Ravi Lund', task_number: 3, task_prefix: 'FEST', created_at: '2026-12-14T09:00:00Z' }] }),
    coreError: null,
  });
  const team = widget('team', 'teamDefinition', {
    teamHealth: { healthCards: [{ userId: 'u', name: 'Ravi Lund', status: 'green', activeTasks: 1 }] }, teamWorkload: teamWorkload(),
    teamLoading: false, teamError: null, oneonePreps: [],
  });
  for (const component of [unread, activity, team]) {
    const markup = html(React.createElement(component, {}));
    assert.match(markup, /<div aria-hidden="true" data-avatar="person" class="rounded-full/);
  }
});

test('the Unread card shows the server\'s preview exactly as sent: it is plain text, never read as markup again (Q01)', () => {
  // The server's preview (the push alert's plain text): what looks like markup here is what the person typed.
  const sent = 'Q&A at 5, AT&T says a<b and <3, use &lt;br&gt; **not bold** [link](x) 👨‍👩‍👧 今日の会…';
  const unread = widget('unread', 'unreadDefinition', {
    core: core({ unread_spaces: [{ space_id: 's', space_name: 'launch', space_type: 'channel', unread_count: 1, last_message: sent, last_message_by: 'Kai Lund' }] }),
    coreError: null,
  });
  const markup = html(React.createElement(unread, {}));
  const line = /<div class="truncate text-\[12px\][^"]*">([^<]*)<\/div>/.exec(markup);
  assert.ok(line, 'the preview line is one text node');
  const shown = line[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
  assert.equal(shown, `Kai: ${sent}`);
});

test('an agent on the Agent card is the agent square, Defty the reversed one', () => {
  const action = (id: string, proposer: string) => ({
    id, proposer, action: 'create_task', params: {}, approval_status: 'approved', executed_at: '2026-12-14T09:00:00Z',
    created_at: '2026-12-14T09:00:00Z', error: null, agent_employee_id: proposer === 'employee' ? 'e1' : null,
  });
  const agent = widget('agent', 'agentDefinition', {
    agentActivity: [action('1', 'employee'), action('2', 'defty')], agentLoading: false, agentError: null,
    agentEmployees: [{ id: 'e1', name: 'Forge' }],
  });
  const markup = html(React.createElement(agent, {}));
  assert.match(markup, /data-avatar="agent"/);
  assert.match(markup, /data-avatar="defty"/);
});

test('a finished action on the Agent card is its receipt, with the same Undo as under its message', () => {
  const agent = widget('agent', 'agentDefinition', {
    agentActivity: [{ id: 'done-1', action: 'post_message', params: {}, approval_status: 'approved', executed_at: '2026-12-14T09:00:00Z', created_at: '2026-12-14T08:00:00Z', error: null, agent_employee_id: null, receipt: { executed_at: '2026-12-14T09:00:00Z' } }],
    agentLoading: false, agentError: null, agentEmployees: [],
  });
  assert.match(html(React.createElement(agent, {})), /data-receipt="done-1"/);
});

// ───── what the pictures showed ─────

test('a Needs you row shows its whole title on a narrow screen, on up to two lines', () => {
  const markup = widgetHtml(core({ attention: [approvalItem('forge')] }), approvals({ count: 1 }));
  const title = /data-row-title="true" class="([^"]*)"/.exec(markup)![1]!;
  assert.match(title, /\bline-clamp-2\b/);
  assert.doesNotMatch(title, /\btruncate\b/);
});

test('the month’s days have their own height, so a wide Calendar card still shows every week', () => {
  const source = readFileSync(new URL('../app/(app)/dashboard/widgets/calendar.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /aspectRatio|aspect-square/);
  // A little lower with a mouse, so six weeks fit the card; a full 44 px touch target on a phone or a touch screen.
  assert.match(source, /className=\{`relative flex h-10 [^`]*\bmax-md:h-11 pointer-coarse:h-11 /);
});

test('the page takes the drawing’s edges, narrower on a phone', () => {
  assert.match(home(), /class="[^"]*\bpx-4\b[^"]*\bmd:px-6\b/);
});

test('a new layout gives Needs you and Today the height of three rows', () => {
  const placed = buildDefaultLayout(true).placements;
  const of = (id: string) => placed.find((p) => p.widgetId === id)!;
  assert.deepEqual([of('deft.needs-you').h, of('deft.today').h, of('deft.calendar').y, of('deft.agent').y], [3, 3, 3, 3]);
});

test('the date has air above and below, and a card’s title stands off its content', () => {
  const markup = home();
  assert.match(markup, /class="[^"]*\bpt-10\b[^"]*"/);
  assert.match(markup, /<p class="lede" style="margin:16px 0 14px/);
  const shell = html(<WidgetShell title="Projects">rows</WidgetShell>);
  assert.match(shell, /<header class="mb-3\.5 /);
  assert.match(shell, /\bpb-4\b/);
  // The 44 px “View” link of a phone reaches into the space around the title instead of adding to it.
  assert.match(html(<WidgetShell title="Projects" href="/tasks">rows</WidgetShell>), /<a[^>]*class="dash-touch-target -my-3 /);
});

// ───── what the second look asked for ─────

const decision = (id: string) => ({ kind: 'recent_decision', severity: 'info', title: `Decision ${id}`, href: `/knowledge?slug=${id}`, wiki_page_id: id, at: null });
const decisions = [decision('a'), decision('b'), decision('c')];

test('while approvals load the card says so, never that nothing needs you', () => {
  const markup = widgetHtml(core(), approvals({ isLoading: true }));
  assert.match(markup, /Loading…/);
  assert.doesNotMatch(markup, /Nothing needs you/);
});

test('a failed count is said under the date too, and an old count is not stated as fact', () => {
  assert.equal(sentence({ queue: approvals({ failed: true }) }).words, 'Could not load approvals.');
  const stale = sentence({ data: core({ overdue: [task('a')] }), queue: approvals({ failed: true, count: 2 }) }).words;
  assert.equal(stale, 'Could not load approvals. One task is overdue.');
});

test('with unread notifications the page does not call the day clear', () => {
  const { lede, words } = sentence({ badge: 2 });
  assert.equal(words, '2 unread notifications.');
  assert.match(lede, /href="\/inbox"/);
});

test('being refused approvals is not a failed load: nothing old stays, and it is not asked again on the clock', async () => {
  let fetcher!: () => Promise<unknown>;
  let options!: { refreshInterval: (latest: unknown) => number };
  let reply: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: false, status: 403, json: async () => ({}) };
  let swr: { data?: unknown[] | null; error?: unknown; isLoading: boolean; mutate: () => void } = { isLoading: false, mutate: () => {} };
  const hook = load('hooks/use-pending-approvals.ts', {
    swr: { __esModule: true, default: (_key: string, given: () => Promise<unknown>, chosen: typeof options) => { fetcher = given; options = chosen; return swr; } },
    '@/lib/api': { api: { get: async () => reply } },
  });
  hook.usePendingApprovals();
  // The answer replaces what was cached, so a later failed poll cannot bring old requests back.
  assert.equal(await fetcher(), null);
  assert.equal(options.refreshInterval(null), 0);
  assert.equal(options.refreshInterval([]), 15_000);

  swr = { data: null, isLoading: false, mutate: () => {} };
  const refused = hook.usePendingApprovals();
  assert.deepEqual(plain([refused.count, refused.denied, refused.failed, refused.ids]), [0, true, false, []]);
  swr = { data: null, error: new Error('down'), isLoading: false, mutate: () => {} };
  assert.equal(hook.usePendingApprovals().denied, true);

  // An answer of neither shape is a failure, and so is a request without an id.
  for (const body of [{ rows: 3 }, { actions: [null] }, { actions: [{ id: '' }] }, [{ id: 7 }]]) {
    reply = { ok: true, status: 200, json: async () => body };
    await assert.rejects(fetcher(), JSON.stringify(body));
  }
});

test('a failed poll keeps the requests last confirmed, so a decided one does not come back', () => {
  let swr: { data?: unknown[]; error?: unknown; isLoading: boolean; mutate: () => void } = { data: [{ id: 'a' }], isLoading: false, mutate: () => {} };
  const hook = load('hooks/use-pending-approvals.ts', { swr: { __esModule: true, default: () => swr }, '@/lib/api': { api: {} } });
  swr = { data: [{ id: 'a' }], error: new Error('down'), isLoading: false, mutate: () => {} };
  assert.deepEqual(plain(hook.usePendingApprovals().ids), ['a']);
  swr = { isLoading: true, mutate: () => {} };
  assert.equal(hook.usePendingApprovals().ids, null);
  swr = { error: new Error('down'), isLoading: false, mutate: () => {} };
  assert.equal(hook.usePendingApprovals().ids, null);
});

test('someone who may not see approvals is told so, without the old rows', () => {
  const markup = widgetHtml(core({ attention: [approvalItem('forge')] }), approvals({ denied: true, ids: [] }));
  assert.match(markup, /You don’t have access to approvals\./);
  assert.doesNotMatch(markup, /needs approval|>Retry<|Nothing needs you/);
});

test('a request decided somewhere else leaves the card and the sentence at the next answer', () => {
  const data = core({ attention: [approvalItem('forge')] });
  const queue = approvals({ count: 0, ids: [] });
  assert.match(widgetHtml(data, queue), /Nothing needs you right now\./);
  assert.doesNotMatch(sentence({ data, queue }).words, /needs? you\./);
  // Until the queue has answered, what loaded stays.
  assert.match(widgetHtml(data, approvals({ count: 0, ids: null })), /needs approval/);
});

test('decisions stand under their own name, and do not count as needing you', () => {
  const only = widgetHtml(core({ attention: decisions }));
  assert.match(only, /Nothing needs you right now\.[^]*Recent decisions[^]*Decision a[^]*Decision b[^]*Decision c/);
  const both = widgetHtml(core({ overdue: [task('a')], attention: [overdueItem, ...decisions] }));
  assert.match(both, /Task a[^]*Recent decisions[^]*Decision a/);
  const card = cardHtml(core({ attention: decisions }));
  assert.match(card, /<h2[^>]*>Recent decisions<\/h2>/);
  assert.doesNotMatch(card, /Needs you/);
});

test('the words name the same asker as the picture, from what the server says and never from a name', () => {
  const item = (id: string, name = 'Agent') => ({ ...approvalItem(id), title: `${name} needs approval: create_task` });
  const rows = (items: unknown[], activity: unknown[]) => html(<AttentionChips items={items as never} activity={activity as never} />);
  assert.match(rows([item('1')], [{ id: '1', proposer: 'defty' }]), /data-avatar="defty"[^]*Defty needs approval: Create task/);
  assert.match(rows([item('1')], [{ id: '1', proposer: 'user', requested_by_name: 'Ravi Lund' }]), /data-avatar="person"[^]*Ravi Lund needs approval/);
  const named = rows([item('1', 'Defty')], [{ id: '1', proposer: 'employee', employee_name: 'Defty' }]);
  assert.match(named, /data-avatar="agent"/);
  assert.doesNotMatch(named, /data-avatar="defty"/);
  assert.match(rows([item('1')], []), />An agent needs approval: Create task</);
});

test('each row of the Agent card names who asked, once, and a connected agent named Defty is not Defty', () => {
  const agent = widget('agent', 'agentDefinition', {
    agentActivity: [{ id: '1', proposer: 'employee', action: 'create_task', params: {}, approval_status: 'pending', executed_at: null, created_at: '2026-12-14T09:00:00Z', error: null, agent_employee_id: 'e1' }],
    agentLoading: false, agentError: null, agentEmployees: [{ id: 'e1', name: 'Defty' }],
  });
  const markup = html(React.createElement(agent, {}));
  assert.match(markup, /data-avatar="agent"/);
  assert.doesNotMatch(markup, /data-avatar="defty"/);
  assert.equal([...markup.replace(/<option[^>]*>[^<]*<\/option>/g, '').matchAll(/>Defty\b/g)].length, 1);
});

test('an agent’s direct message and an agent’s activity wear the agent square', () => {
  const unread = widget('unread', 'unreadDefinition', {
    core: core({ unread_spaces: [{ space_id: 's', space_name: 'Forge', space_type: 'dm', unread_count: 1, last_message: null, dm_kind: 'agent' }] }), coreError: null,
  });
  const activity = widget('activity', 'activityDefinition', {
    core: core({ recent_activity: [{ id: '1', action: 'created', user_name: 'Forge', user_kind: 'agent', task_number: 3, task_prefix: 'FEST', created_at: '2026-12-14T09:00:00Z' }] }), coreError: null,
  });
  for (const component of [unread, activity]) assert.match(html(React.createElement(component, {})), /data-avatar="agent"/);
});

test('an approval that wants a full read says so in words', () => {
  const full = widgetHtml(core({ attention: [{ ...approvalItem('forge'), severity: 'critical' }] }), approvals({ count: 1 }));
  assert.match(full, />Full review</);
  assert.doesNotMatch(widgetHtml(core({ attention: [approvalItem('forge')] }), approvals({ count: 1 })), /Full review/);
});

test('with more waiting than the rows show, a last row leads to the rest', () => {
  const attention = [approvalItem('a'), approvalItem('b'), approvalItem('c')];
  const many = widgetHtml(core({ attention }), approvals({ count: 30 }));
  assert.match(many, /<a[^>]*href="\/inbox\?tab=approvals"[^>]*>27 more<\/a>/);
  assert.doesNotMatch(widgetHtml(core({ attention }), approvals({ count: 3 })), /\bmore</);
});

test('the drawer does not offer the card that already stands above a saved layout', () => {
  const offered = (id: string, fixed: boolean) => ({ id, title: id, category: 'work', fixed, defaultSize: { w: 4, h: 4 } });
  const drawer = load('app/(app)/dashboard/grid/add-widget-drawer.tsx', {
    '../lib/registry': { allWidgets: () => [offered('Needs you', true), offered('Today', false)] },
    '../lib/use-dialog-a11y': { useDialogA11y: () => {} },
  });
  const markup = html(React.createElement(drawer.AddWidgetDrawer, { open: true, onClose: () => {}, onAdd: () => {}, layout: { version: 2, placements: [] }, ctx: {} }));
  assert.match(markup, />Today</);
  assert.doesNotMatch(markup, />Needs you</);
});

test('each “View” link says of what, focus rings have room, and a card being arranged cannot be reached into', () => {
  assert.match(html(<WidgetShell title="Today" href="/tasks">rows</WidgetShell>), /aria-label="View Today"/);
  assert.match(html(<WidgetShell title="Today">rows</WidgetShell>), /class="-m-1 min-h-0 flex-1 overflow-auto p-1"/);
  assert.match(html(<WidgetShell title="Today" editMode>rows</WidgetShell>), /inert=""/);
  assert.doesNotMatch(html(<WidgetShell title="Today">rows</WidgetShell>), /inert/);
});

test('team health is a word beside its colour, and the 1:1 window opens over the page', () => {
  const team = widget('team', 'teamDefinition', {
    teamHealth: { healthCards: [{ userId: 'u', name: 'Ravi Lund', status: 'red', activeTasks: 1 }] }, teamWorkload: teamWorkload(),
    teamLoading: false, teamError: null, oneonePreps: [],
  });
  const markup = html(React.createElement(team, {}));
  assert.equal([...markup.matchAll(/Overloaded/g)].length, 2, 'once in the key, once beside the person');
  const source = readFileSync(new URL('../app/(app)/dashboard/widgets/team.tsx', import.meta.url), 'utf8');
  assert.match(source, /createPortal\(/);
});

test('the Team card gives each person overdue, due this week and active tasks, and each number opens exactly those', () => {
  const card = (data: Record<string, unknown>) => html(React.createElement(widget('team', 'teamDefinition', { teamHealth: null, teamError: null, teamWorkload: null, teamWorkloadError: null, oneonePreps: [], ...data }), {}));
  const markup = card({ teamWorkload: teamWorkload({ user_id: 'u1', name: 'Ravi Lund', overdue: 3, due_this_week: 2, active: 5 }, { user_id: 'u2', name: 'Mei Tan', overdue: 0, due_this_week: 0, active: 0 }) });
  assert.deepEqual([...markup.matchAll(/<th scope="col"[^>]*>([^<]*)</g)].map((match) => match[1]), ['Person', 'Overdue', 'This week', 'Active']);
  const links = [...markup.matchAll(/<a [^>]*>/g)].map(([tag]) => [/aria-label="([^"]*)"/.exec(tag)![1], Object.fromEntries(new URL(/href="([^"]*)"/.exec(tag)![1]!.replace(/&amp;/g, '&'), 'http://x').searchParams)]);
  const open = 'backlog,todo,in_progress,in_review';
  assert.deepEqual(links, [
    ['Ravi Lund: 3 overdue', { view: 'my', person: 'u1', status: open, dateTo: '2026-12-13' }],
    ['Ravi Lund: 2 due this week', { view: 'my', person: 'u1', status: open, dateFrom: '2026-12-14', dateTo: '2026-12-21' }],
    ['Ravi Lund: 5 active', { view: 'my', person: 'u1', status: 'todo,in_progress,in_review' }],
  ], 'nothing to open where there is no task');
  assert.equal([...markup.matchAll(/A task with two people counts for both\./g)].length, 1);
  assert.match(markup, /Counts tasks you can see\. This week is 14 to 21 Dec\./);
  assert.match(card({ teamWorkload: { ...teamWorkload(), today: '2026-12-28', week_end: '2027-01-04' } }), /This week is 28 Dec to 4 Jan\./);
  assert.doesNotMatch(markup, /On track/, 'no key to a health that is not there');
  assert.match(card({}), /role="status"[^>]*>Loading/);
  assert.match(card({ teamWorkloadError: 'Couldn’t load the team’s tasks.' }), /role="alert"[^>]*>Couldn’t load the team’s tasks\./);
  assert.match(card({ teamWorkload: { ...teamWorkload(), people: [] } }), /No one else is in this workspace yet\./);
  assert.match(card({ teamWorkload: teamWorkload(), teamError: 'x' }), /Couldn’t load team health\.[^]*Ravi Lund/, 'the numbers stay when only the health is missing');
});

test('the chosen day differs from today by more than a fill, and overdue has the octagon', () => {
  const calendar = readFileSync(new URL('../app/(app)/dashboard/widgets/calendar.tsx', import.meta.url), 'utf8');
  assert.match(calendar, /isSelected \? '[^']*underline[^']*'/);
  const markup = widgetHtml(core({ overdue: [], attention: [overdueItem] }));
  assert.match(markup, /lucide-octagon-minus/);
  assert.doesNotMatch(markup, /lucide-circle-minus/);
});

test('project links are a full touch target', () => {
  const projects = widget('projects', 'projectsDefinition', {
    core: core({ projects: [{ id: 'p', name: 'Fest', prefix: 'FEST', color: null, total_tasks: 2, done_tasks: 1, my_tasks: 1 }] }), coreError: null,
  });
  assert.match(html(React.createElement(projects, {})), /<a[^>]*class="[^"]*\bmax-md:min-h-11 pointer-coarse:min-h-11\b/);
});

test('the icon helper nothing used is gone', () => {
  assert.equal((shared as Record<string, unknown>).agentActionIcon, undefined);
});

test('showing a layout saves nothing: only arranging it does', () => {
  // The grid reports its layout as it mounts and as the window changes. A 169 layout nobody touched stays as saved.
  const source = readFileSync(new URL('../app/(app)/dashboard/grid/dashboard-grid.tsx', import.meta.url), 'utf8');
  assert.match(source, /const handleChange = [^]{0,200}?if \(!onLayoutChange \|\| !editMode\) return;/);
});

test('refused is said in both cards, and nothing is called empty or clear beside it', () => {
  const refused = approvals({ denied: true, ids: [] });
  for (const markup of [widgetHtml(core(), refused), cardHtml(core(), refused)]) {
    assert.match(markup, /You don’t have access to approvals\./);
    assert.doesNotMatch(markup, /Nothing needs you|Loading…/);
  }
  assert.match(cardHtml(core(), refused), />Needs you<\/h2>/);
  assert.doesNotMatch(sentence({ queue: refused }).words, /clear slate/i);
});

test('a card that could not load what needs you says so above a saved layout too', () => {
  assert.match(cardHtml(null, approvals(), 'down'), /Couldn’t load what needs you\./);
});

test('the day is called clear only when every count is known and no agent action failed', () => {
  assert.doesNotMatch(sentence({ badgeKnown: false }).words, /clear slate/i);
  assert.doesNotMatch(sentence({ queue: approvals({ isLoading: true }) }).words, /clear slate/i);
  const failed = { kind: 'agent_error', severity: 'warning', title: 'Scout action failed', href: '/inbox', action_id: 'x', at: null };
  assert.doesNotMatch(sentence({ data: core({ attention: [failed] }) }).words, /clear slate/i);
});

test('an unread count that did not load is not a count of none', async () => {
  let fetcher!: () => Promise<unknown>;
  let reply: { ok: boolean; status?: number; json: () => Promise<unknown> } = { ok: false, status: 500, json: async () => ({}) };
  let swr: { data?: unknown; error?: unknown } = {};
  const hook = load('hooks/use-inbox-count.ts', {
    react: { ...React, useEffect: () => {} },
    swr: { __esModule: true, default: (_key: string, given: () => Promise<unknown>) => { fetcher = given; return { mutate: async () => undefined, ...swr }; }, mutate: async () => undefined },
    '@/lib/api': { api: { get: async () => reply } },
    '@/lib/socket': { getSocket: () => ({ on() {}, off() {} }) },
    '@/lib/load-error': loadError,
  });
  assert.deepEqual(plain(hook.useInboxCount()), { count: 0, hasUnread: false, known: false, open: null, failed: false, openFailed: false, paused: false });
  // A refused read throws, so SWR keeps the last counts that loaded (round 3, point 5).
  await assert.rejects(fetcher());
  reply = { ok: false, status: 503, json: async () => ({ code: 'DATABASE_UNAVAILABLE', error: 'Database unavailable' }) };
  await assert.rejects(fetcher(), (err: unknown) => !loadError.isPausedLoadError(err) && /Unable to load the count \(503\)/.test(String(err)));
  reply = { ok: false, status: 503, json: async () => ({ code: 'PAUSED', error: pausedNotice.PAUSED_READ_MESSAGE }) };
  await assert.rejects(fetcher(), (err: unknown) => loadError.isPausedLoadError(err));
  reply = { ok: true, json: async () => ({}) };
  assert.equal(await fetcher(), null);
  reply = { ok: true, json: async () => ({ counts: { needs_you: { unseen: 0 } } }) };
  assert.deepEqual(plain(await fetcher()), { unseen: 0, open: null });
  // Q17: the same answer says how many items the Needs you lane holds open, seen or not.
  reply = { ok: true, json: async () => ({ counts: { needs_you: { unseen: 0, count: 34 } } }) };
  assert.deepEqual(plain(await fetcher()), { unseen: 0, open: 34 });
  swr = { data: null };
  assert.equal(hook.useInboxCount().known, false);
  assert.equal(hook.useInboxCount().failed, true);
  swr = { error: new Error('down') };
  assert.equal(hook.useInboxCount().known, false);
  assert.equal(hook.useInboxCount().failed, true);
  assert.equal(hook.useInboxCount().openFailed, true);
  assert.equal(hook.useInboxCount().paused, false);
  swr = { error: new loadError.PausedLoadError() };
  assert.equal(hook.useInboxCount().openFailed, true);
  assert.equal(hook.useInboxCount().paused, true);
  // Round 3, point 5: one failed poll over counts that loaded is no failure on screen; the last counts stand.
  swr = { data: { unseen: 2, open: 5 }, error: new Error('down') };
  assert.deepEqual(plain(hook.useInboxCount()), { count: 2, hasUnread: true, known: true, open: 5, failed: false, openFailed: false, paused: false });
  swr = { data: { unseen: 2, open: 5 }, error: new loadError.PausedLoadError() };
  assert.deepEqual(plain(hook.useInboxCount()), { count: 2, hasUnread: true, known: true, open: 5, failed: false, openFailed: false, paused: false });
  swr = { data: { unseen: 0, open: 34 } };
  assert.equal(hook.useInboxCount().known, true);
  assert.equal(hook.useInboxCount().open, 34);
  // Round 2, point 4: an answer with an unseen count but no open count is not a lane of none, and not loading either.
  swr = { data: { unseen: 0, open: null } };
  assert.equal(hook.useInboxCount().open, null);
  assert.equal(hook.useInboxCount().openFailed, true);
  swr = {};
  assert.equal(hook.useInboxCount().openFailed, false, 'still loading');
});

test('the rest of the waiting approvals are counted when other rows are full, and at the queue’s limit', () => {
  const tasks = [task('a'), task('b'), task('c')];
  const attention = tasks.map((t) => ({ ...overdueItem, task_id: t.id }));
  const full = core({ overdue: tasks, attention });
  assert.match(widgetHtml(full, approvals({ count: 30 })), /30 approvals are waiting in Notifications\./);
  assert.match(widgetHtml(full, approvals({ count: 50 })), /50\+ approvals are waiting in Notifications\./);
  const listed = core({ attention: [approvalItem('a'), approvalItem('b'), approvalItem('c')] });
  assert.match(widgetHtml(listed, approvals({ count: 50 })), />47\+ more<\/a>/);
  assert.match(sentence({ queue: approvals({ count: 50 }) }).words, /50\+ things need you\./);
});

test('someone refused the queue is offered no Review on the Agent card', () => {
  const data = {
    agentActivity: [{ id: 'p', action: 'post_message', params: {}, approval_status: 'pending', viewer_can_review: true, executed_at: null, created_at: '2026-12-14T08:00:00Z', error: null, agent_employee_id: null }],
    agentLoading: false, agentError: null, agentEmployees: [], refreshAgentActivity: async () => {},
  };
  const agent = widget('agent', 'agentDefinition', data, approvals({ denied: true, ids: [] }));
  assert.doesNotMatch(html(React.createElement(agent, {})), /Review in Notifications/);
});

test('a long name breaks inside the Agent card', () => {
  const agent = widget('agent', 'agentDefinition', {
    agentActivity: [{ id: '1', proposer: 'employee', action: 'create_task', params: {}, approval_status: 'approved', executed_at: null, created_at: '2026-12-14T09:00:00Z', error: null, agent_employee_id: 'e1' }],
    agentLoading: false, agentError: null, agentEmployees: [{ id: 'e1', name: 'A'.repeat(90) }],
  });
  assert.match(html(React.createElement(agent, {})), /<p class="[^"]*\[overflow-wrap:anywhere\][^"]*">A{90}/);
});

test('a row that opens something is a full touch target on every touch screen', () => {
  assert.match(shared.HOME_ROW_LINK, /(^| )pointer-coarse:min-h-\[44px\]( |$)/);
});

test('a one-column card has a height of its own only where the person gave it one', () => {
  const source = { i: 'my-work', x: 0, y: 0, w: 8, h: 5, minH: 3 };
  const entry = (h: number) => [{ i: 'my-work', x: 0, y: 0, w: 2, h }];
  assert.equal(ownNarrowHeight(source, undefined), undefined);
  assert.equal(ownNarrowHeight(source, []), undefined);
  assert.equal(ownNarrowHeight(source, entry(5)), undefined);
  assert.equal(ownNarrowHeight(source, entry(3)), 3);
  assert.equal(ownNarrowHeight(source, entry(1)), 3, 'no less than the card’s smallest');
});

test('a slower, older read never replaces a newer one, and a failed one is tried again until one works', async () => {
  // Loaded here, so that only this test fails while the file is not there.
  const { inOrder } = await import('@/app/(app)/dashboard/lib/in-order');
  const asked: ((answer: { ok: boolean; data?: string }) => void)[] = [];
  const used: unknown[] = [];
  let behind = false;
  const reads = inOrder(() => new Promise<{ ok: boolean; data?: string }>((resolve) => asked.push(resolve)),
    (answer) => used.push(answer.data), (value) => { behind = value; }, 5);
  const later = () => new Promise((resolve) => setTimeout(resolve, 30));

  const first = reads.run();
  const second = reads.run();
  asked[1]!({ ok: true, data: 'new' });
  await second;
  asked[0]!({ ok: true, data: 'old' });
  await first;
  assert.deepEqual(used, ['new']);
  assert.equal(behind, false);

  const third = reads.run();
  assert.equal(behind, true, 'behind while it reads');
  asked[2]!({ ok: false });
  await third;
  await later();
  asked[3]!({ ok: false });
  await later();
  assert.equal(behind, true, 'and while it keeps failing');
  asked[4]!({ ok: true, data: 'later' });
  await later();
  assert.deepEqual(used, ['new', 'later']);
  assert.equal(behind, false);
  assert.equal(asked.length, 5, 'once one works it stops');
  reads.stop();
});

test('a request the whole queue no longer holds is not shown as awaiting me', () => {
  const row = (viewer_can_review: boolean) => ({
    agentActivity: [{ id: 'p', action: 'post_message', params: {}, approval_status: 'pending', viewer_can_review, executed_at: null, created_at: '2026-12-14T08:00:00Z', error: null, agent_employee_id: null }],
    agentLoading: false, agentError: null, agentEmployees: [], refreshAgentActivity: async () => {},
  });
  const shown = (queue: Approvals, mine = true) => html(React.createElement(widget('agent', 'agentDefinition', row(mine), queue), {}));
  const gone = shown(approvals({ ids: ['other'] }));
  assert.doesNotMatch(gone, /Awaiting approval|Review in Notifications/);
  assert.match(shown(approvals({ ids: ['p'] })), /Awaiting approval[^]*Review in Notifications/);
  // A full queue may not be all of it, and another reviewer's request is not in mine at all.
  assert.match(shown(approvals({ ids: Array.from({ length: 50 }, (_, i) => `q${i}`) })), /Awaiting approval/);
  assert.match(shown(approvals({ ids: [] }), false), /Awaiting approval/);
  assert.match(shown(approvals({ ids: null })), /Awaiting approval/);
});

test('the day is not called clear while the agent activity is unread, unreadable or holds a failure', () => {
  assert.match(sentence({}).words, /clear slate/);
  const failed = { id: 'x', approval_status: 'approved', executed_at: '2026-12-14T09:00:00Z', error: 'no' };
  for (const activity of [{ agentLoading: true }, { agentError: 'down' }, { agentBehind: true }, { agentActivity: [failed] }]) {
    assert.doesNotMatch(sentence({ activity }).words, /clear slate/i, JSON.stringify(activity));
  }
  // A rejection gives its reason in the same field, and is not a failure.
  assert.match(sentence({ activity: { agentActivity: [{ ...failed, approval_status: 'rejected', executed_at: null }] } }).words, /clear slate/);
});

test('a card can be scrolled by keyboard only where it scrolls and holds nothing to focus', () => {
  const node = (scrollHeight: number, holds: boolean) => ({ scrollHeight, clientHeight: 200, querySelector: () => (holds ? {} : null) }) as unknown as HTMLElement;
  assert.equal(needsKeyboardScroll(node(400, false)), true);
  assert.equal(needsKeyboardScroll(node(400, true)), false);
  assert.equal(needsKeyboardScroll(node(200, false)), false);
});

// ───── QA 170 (piece 22a) ─────

test('Q16: a guest with no project is not offered New task; with a project, or as a member, it is there', () => {
  assert.doesNotMatch(home({ role: 'guest', data: core({ projects: [] }) }), />New task</);
  assert.match(home({ role: 'guest', data: core({ projects: [{ id: 'p', name: 'Fest' }] }) }), /href="\/tasks\?new=1"[^>]*>[^]*?New task/);
  // A member with no project still has somewhere to go: Tasks offers Create project.
  assert.match(home({ role: 'member', data: core({ projects: [] }) }), />New task</);
  assert.equal(helpers.canOfferNewTask(true, null), false, 'not before the guest\u2019s projects are known');
});

test('Q17: Needs you never says nothing while the Notifications lane of that name holds open items', () => {
  const lane = laneOf;
  const markup = widgetHtml(core(), approvals(), null, lane(34));
  assert.doesNotMatch(markup, /Nothing needs you/);
  assert.match(markup, /href="\/inbox\?tab=needs_you"[^]*34 items are waiting in Notifications\./);
  assert.match(cardHtml(core(), approvals(), null, lane(1)), />Needs you<\/h2>[^]*One item is waiting in Notifications\./);
  // Beside rows of its own, the lane is one quiet link, not a second row saying the same.
  const withRows = widgetHtml(core({ overdue: [task('a')], attention: [overdueItem] }), approvals(), null, lane(34));
  assert.match(withRows, />All 34 in Notifications</);
  assert.doesNotMatch(withRows, /items are waiting in Notifications/);
  // Not known yet: no claim of nothing; could not load: no claim either.
  assert.doesNotMatch(widgetHtml(core(), approvals(), null, lane(null)), /Nothing needs you/);
  assert.doesNotMatch(widgetHtml(core(), approvals(), null, lane(null, true)), /Nothing needs you/);
  assert.match(widgetHtml(core(), approvals(), null, lane(0)), /Nothing needs you right now\./);
  // The sentence under the date does not call the day clear either.
  assert.doesNotMatch(sentence({ laneOpen: 34 }).words, /clear slate/i);
  assert.match(sentence({ laneOpen: 0 }).words, /clear slate/i);
});

test('Q18: Home\u2019s unread total is the Chat badge\u2019s, not the sum of the dashboard\u2019s eight listed spaces', () => {
  // The dashboard lists its eight busiest spaces; the badge counts every space.
  const listed = Array.from({ length: 8 }, (_, i) => ({ space_id: `s${i}`, unread_count: 7 }));
  const chatCounts = new Map([...listed.map((u) => [u.space_id, u.unread_count] as const), ['s8', 4], ['s9', 3], ['muted-zero', 0]]);
  const { words } = sentence({ data: core({ unread_spaces: listed }), chatCounts });
  assert.match(words, /Across the workspace, 63 unread messages across 10 spaces\./);
  assert.deepEqual(plain(helpers.unreadSummary(chatCounts)), { total: 63, spaces: 10 });
});

test('Q01: the unread preview reads as plain words: the server takes the Markdown marks out, the card shows its text', () => {
  // The server sends "**Daily standup** \u2014 **In progress:** ship the notes" as below (apps/api lib/message-preview-text.ts).
  const unread = widget('unread', 'unreadDefinition', {
    core: core({ unread_spaces: [{ space_id: 's', space_name: 'general', space_type: 'public', unread_count: 3, last_message: 'Daily standup \u2014 In progress: ship the notes', last_message_by: 'Nadia Ali' }] }), coreError: null,
  });
  const markup = html(React.createElement(unread, {}));
  assert.match(markup, /Nadia: Daily standup \u2014 In progress: ship the notes/);
  assert.doesNotMatch(markup, /\*\*/);
});

// ───── QA 170 (piece 22a), round 2 ─────

test('round 2, point 4: open items in Notifications with a quiet bell are said under the date, with the way to them', () => {
  const { lede, words } = sentence({ laneOpen: 34 });
  assert.equal(words, '34 items are waiting in Notifications.');
  assert.match(lede, /href="\/inbox\?tab=needs_you"[^>]*>34 items are waiting in Notifications\./);
  assert.equal(sentence({ laneOpen: 1 }).words, 'One item is waiting in Notifications.');
});

test('round 2, point 4: only a known zero in the lane gives the all-clear', () => {
  // Not known (loading, or the answer left the count out): nothing is claimed.
  assert.equal(sentence({ laneOpen: null }).words, '');
  assert.equal(sentence({ laneOpen: null, laneFailed: true }).words, '');
  assert.match(sentence({ laneOpen: 0 }).words, /clear slate/);
  for (const [field, value] of [['laneOpen', null], ['laneOpen', 3], ['badgeKnown', false], ['unreadKnown', false], ['approvalsLoading', true], ['approvalsFailed', true]] as const) {
    const known = { badge: 0, badgeKnown: true, laneOpen: 0 as number | null, unreadKnown: true, approvalsLoading: false, approvalsFailed: false, approvalsDenied: false, activityUnsure: false, agentError: false };
    assert.equal(helpers.isClearSlate(known), true);
    assert.equal(helpers.isClearSlate({ ...known, [field]: value }), false, `${field}: ${value}`);
  }
});

test('round 2, point 4: a lane that could not be read is said in both cards, with Retry and the way to Notifications', () => {
  for (const markup of [widgetHtml(core(), approvals(), null, laneOf(null, true)), cardHtml(core(), approvals(), null, laneOf(null, true))]) {
    assert.match(markup, /role="alert"[^>]*>[^]*Couldn’t check what waits in Notifications\./);
    assert.match(markup, />Retry</);
    assert.match(markup, /href="\/inbox\?tab=needs_you"[^>]*>Open</);
    assert.doesNotMatch(markup, /Nothing needs you|Loading…/);
  }
  // The card is there, titled, and not blank.
  assert.match(cardHtml(core(), approvals(), null, laneOf(null, true)), />Needs you<\/h2>/);
  // Read but without its open count: the same, never a Loading… that does not end.
  const unknownCount: Lane = { open: null, failed: false, openFailed: true, retry: () => {} };
  assert.match(widgetHtml(core(), approvals(), null, unknownCount), /Couldn’t check what waits in Notifications\./);
  assert.doesNotMatch(widgetHtml(core(), approvals(), null, unknownCount), /Loading…/);
});

test('a paused workspace shows the paused message on Home without Retry and Open', () => {
  for (const markup of [widgetHtml(core(), approvals(), null, laneOf(null, true, true)), cardHtml(core(), approvals(), null, laneOf(null, true, true))]) {
    assert.ok(markup.includes(pausedNotice.PAUSED_READ_MESSAGE), markup);
    assert.doesNotMatch(markup, />Retry<|>Open<|role="alert"|Couldn’t check what waits in Notifications\.|Nothing needs you|Loading…/);
  }
});

test('round 2, point 5: an unread map that never loaded is not "none unread"', () => {
  // The layout's map before /api/spaces/unread answered: empty. The day is not called clear on it.
  assert.doesNotMatch(sentence({ unreadLoaded: false, chatCounts: new Map() }).words, /clear slate/);
  // The dashboard's own list stands in meanwhile.
  assert.match(sentence({ unreadLoaded: false, chatCounts: new Map(), data: core({ unread_spaces: [{ space_id: 's', unread_count: 5 }] }) }).words,
    /5 unread messages across 1 space\./);
  // Once read, a confirmed zero (a room read since) is the answer, whatever the dashboard read earlier.
  assert.match(sentence({ unreadLoaded: true, chatCounts: new Map(), data: core({ unread_spaces: [{ space_id: 's', unread_count: 5 }] }) }).words, /clear slate/);
});

test('round 2, point 18: one item in Notifications beside rows of its own is not "All 1"', () => {
  const withRows = (open: number) => widgetHtml(core({ overdue: [task('a')], attention: [overdueItem] }), approvals(), null, laneOf(open));
  assert.match(withRows(1), />See it in Notifications</);
  assert.doesNotMatch(withRows(1), /All 1 /);
  assert.match(withRows(2), />All 2 in Notifications</);
});
