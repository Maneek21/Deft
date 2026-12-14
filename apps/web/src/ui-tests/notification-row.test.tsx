import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AttentionRow, RowActionHelp, rowActionsOf } from '@/components/attention-row';
import type { AttentionItem } from '@/hooks/use-attention';

// A row of the Notifications page and of the bell (170): the buttons beside the link, what each says it does, and long
// names. notifications-mounted.test.ts presses them.
const item = (extra: Partial<AttentionItem> = {}): AttentionItem => ({
  id: 'n1', org_id: 'org', user_id: 'me', kind: 'task_assigned', lane: 'needs_you', priority: 'normal', state: 'open_seen',
  source_type: 'task', source_id: 't1', title: 'Forge gave you BCN-17', body: 'Book the van', link: '/tasks?task=t1', metadata: {},
  last_event_at: new Date().toISOString(), event_count: 1, snoozed_until: null, created_at: new Date().toISOString(), approval: null, ...extra,
});
const AI = { classification_source: 'bounded_ai' };
const none = () => undefined;
const row = (value: AttentionItem, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(AttentionRow, {
  item: value, onSeen: none, onAcknowledge: none, onResolve: none, onSnooze: none, onFeedback: none, ...props,
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*title="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map((m) => ({ does: m[1]!, label: m[2]! }));

test('no button is inside the link, and the link still holds the title and the text', () => {
  const html = row(item({ metadata: AI, priority: 'high' }), { actions: createElement('button', { type: 'button', title: 'x' }, 'Grant') });
  const links = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)];
  assert.equal(links.length, 1, 'one link');
  assert.equal(links[0]![1], '/tasks?task=t1');
  assert.match(links[0]![2]!, /Forge gave you BCN-17/);
  assert.match(links[0]![2]!, /Book the van/);
  assert.doesNotMatch(links[0]![2]!, /<button/);
  assert.match(html, />Grant<\/button>/);
});

test('every control of 169 is there, for the rows that had it', () => {
  const labels = (value: AttentionItem, props?: Record<string, unknown>) => buttons(row(value, props)).map((b) => b.label);
  assert.deepEqual(labels(item()), ['Own this', 'Later', 'Clear']);
  assert.deepEqual(labels(item({ lane: 'updates' })), ['Later', 'Clear']);
  assert.deepEqual(labels(item({ state: 'acknowledged' })), ['Later', 'Clear']);
  assert.deepEqual(labels(item({ metadata: AI })), ['Own this', 'Later', 'Clear', 'Not for me']);
  assert.deepEqual(labels(item({ metadata: AI, priority: 'high' })), ['Own this', 'Later', 'Clear', 'Not for me', 'Not urgent']);
  assert.deepEqual(labels(item({ metadata: AI, priority: 'high' }), { onFeedback: undefined }), ['Own this', 'Later', 'Clear'], 'the bell takes no feedback');
});

test('a closed row in Activity has no button, because the server changes only open ones', () => {
  for (const state of ['resolved', 'expired', 'superseded'] as const) assert.deepEqual(buttons(row(item({ state, metadata: AI, priority: 'high' }))), [], state);
});

test('each button says in one line what it does', () => {
  const all = buttons(row(item({ metadata: AI, priority: 'high' })));
  const does = Object.fromEntries(all.map((b) => [b.label, b.does]));
  // What the routes in apps/api/src/routes/attention.ts do.
  assert.match(does['Own this']!, /stays in this list/i);
  assert.match(does.Later!, /about an hour/i);
  assert.match(does.Clear!, /Activity/);
  assert.match(does['Not for me']!, /Activity/);
  assert.match(does['Not urgent']!, /normal priority.*stays in this list/i);
  for (const line of Object.values(does)) assert.ok(line.length <= 90, line);
});

test('the same lines can be read without a mouse, for the buttons on screen only', () => {
  const actions = rowActionsOf([item(), item({ id: 'n2', metadata: AI })], true);
  const html = renderToStaticMarkup(createElement(RowActionHelp, { id: 'help', actions }));
  for (const word of ['Own this', 'Later', 'Clear', 'Not for me']) assert.match(html, new RegExp(`>${word}<`));
  assert.doesNotMatch(html, /Not urgent/);
  assert.match(html, /about an hour/);
  assert.deepEqual(rowActionsOf([item({ state: 'resolved' })], true), []);
  assert.deepEqual(rowActionsOf([item({ kind: 'approval', approval: {} as AttentionItem['approval'] })], true), [], 'an approval has its own card');
});

test('a long title wraps, and is not cut', () => {
  const html = row(item({ title: `Ana mentioned you in #${'launch-week-'.repeat(12)}` }));
  assert.doesNotMatch(html, /truncate/);
  const title = html.match(/<p[^>]*class="([^"]*)"[^>]*>Ana mentioned/);
  assert.ok(title);
  assert.match(title[1]!, /overflow-wrap:anywhere/);
  assert.doesNotMatch(title[1]!, /line-clamp/);
});

test('new, more and urgent are words too, not only a dot, a number and a colour', () => {
  const html = row(item({ state: 'open_unseen', event_count: 3, priority: 'critical' }));
  assert.match(html, /class="sr-only">New/);
  assert.match(html, /aria-label="2 more"|class="sr-only">[^<]*more/);
  assert.match(html, /class="sr-only">Urgent/);
  assert.doesNotMatch(row(item()), /sr-only">(New|Urgent|High priority)/);
});

test('a row you own says so', () => {
  assert.match(row(item({ state: 'acknowledged' })), />Yours</);
  assert.doesNotMatch(row(item()), />Yours</);
});

test('an agent\'s suggestion carries the slash, not a sparkle', () => {
  const html = row(item({ kind: 'agent_suggestion' }));
  assert.match(html, /--agent-square-bg/);
  assert.doesNotMatch(html, /sparkles/);
});

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
test('the page, the bell, Home, Settings and app history all say Notifications', () => {
  for (const [file, text] of [
    ['../app/(app)/inbox/page.tsx', /title="Notifications"/],
    ['../components/notification-panel.tsx', /Open Notifications/],
    ['../app/(app)/dashboard/page.tsx', /waiting in Notifications/],
    ['../app/(app)/dashboard/widgets/agent.tsx', /Review in Notifications/],
    ['../app/(app)/settings/agent/page.tsx', /Notifications &gt; Approvals/],
    ['../components/modules/module-app-run-history.tsx', /Open Notifications/],
  ] as const) {
    const text169 = /in your Inbox|Open Inbox|Review in Inbox|>Inbox &gt;|Could not load Inbox|Inbox lanes|^\s*Inbox\s*$/m;
    assert.match(source(file), text, file);
    assert.doesNotMatch(source(file), text169, file);
  }
});
