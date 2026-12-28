import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AttentionRow, RowActionHelp, rowActionsOf } from '@/components/attention-row';
import type { AttentionItem } from '@/hooks/use-attention';
import { isNoAccess, keepingRefusal, listWorked, LoadError } from '@/lib/load-error';
import { approvalRowId, inCards, inListOrder } from '@/lib/notification-order';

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
const buttons = (html: string) => [...html.matchAll(/<button[^>]*title="([^"]+)"[^>]*>(?:<svg.*?<\/svg>)?([^<]+)<\/button>/g)].map((m) => ({ does: m[1]!, label: m[2]! }));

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
  assert.match(html, />Urgent<\/span>/);
  assert.match(row(item({ priority: 'high' })), />High<\/span>/);
  assert.doesNotMatch(row(item()), />(New|Urgent|High)</);
});

test('Own this has its outline, Later and Clear their icons, and the time has digits of one width', () => {
  const html = row(item({ metadata: AI, priority: 'high' }));
  for (const [icon, label] of [['clock-3', 'Later'], ['x', 'Clear']]) {
    assert.match(html, new RegExp(`lucide-${icon}[ "][^>]*aria-hidden="true"[^>]*>(?:(?!<button).)*?${label}<`), label);
  }
  const outlined = [...html.matchAll(/<button[^>]*data-row-action="([a-z_]+)"[^>]*class="[^"]*deft-btn-secondary/g)].map((m) => m[1]);
  assert.deepEqual(outlined, ['own']);
  assert.match(html, /class="deft-num[^"]*">[^<]+<\/span>/);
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

const kept = (id: string, at?: string) => ({ id: approvalRowId(id), at });
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 14, 12, minutes)).toISOString();
const listed = (id: string, minutes: number, extra: Partial<AttentionItem> = {}) => item({ id, last_event_at: at(minutes), ...extra });
const waits = (id: string, minutes: number) => listed(`i-${id}`, minutes, { kind: 'approval', approval: { id } as AttentionItem['approval'] });
const order = (...args: Parameters<typeof inListOrder>) => inListOrder(...args).map((entry) => `${entry.id}${entry.kept ? ' kept' : ''}`);

test('what was decided here keeps the place its card had', () => {
  const rows = [listed('a', 50), waits('one', 40), listed('b', 30), listed('c', 10)];
  assert.deepEqual(order(rows, []), ['a', 'approval:one', 'b', 'c']);
  // The list still has it, then it has let it go: the same place under the same name.
  assert.deepEqual(order(rows, [kept('one', at(40))]), ['a', 'approval:one kept', 'b', 'c']);
  const left = rows.filter((one) => one.id !== 'i-one');
  assert.deepEqual(order(left, [kept('one', at(40))]), ['a', 'approval:one kept', 'b', 'c']);
  // Something new came in above, an earlier one was decided too, and one lies under the last row.
  assert.deepEqual(order([listed('new', 59), ...left], [kept('two', at(5)), kept('one', at(40)), kept('three', at(20))]),
    ['new', 'a', 'approval:one kept', 'b', 'approval:three kept', 'c', 'approval:two kept']);
  assert.deepEqual(order([], [kept('two', at(5)), kept('one', at(40))]), ['approval:one kept', 'approval:two kept']);
  assert.deepEqual(order([listed('a', 50)], [kept('one')]), ['approval:one kept', 'a'], 'a place nobody knows is the top');
});

test('what was made at the same moment keeps the server\'s order, by id downwards', () => {
  const same = [waits('three', 40), waits('one', 40), listed('a', 40)];
  const mine = (id: string) => ({ ...kept(id, at(40)), itemId: `i-${id}` });
  for (const id of ['three', 'one']) {
    assert.deepEqual(order(same.filter((one) => one.id !== `i-${id}`), [mine(id)]).map((one) => one.replace(' kept', '')), ['approval:three', 'approval:one', 'a']);
  }
  assert.deepEqual(order([listed('a', 40)], [mine('one'), mine('three')]), ['approval:three kept', 'approval:one kept', 'a']);
});

test('a refusal holds for each list until that list was read again, and a late older answer does not end it', async () => {
  const asks = (list: string, answer: () => Promise<unknown>) => keepingRefusal('feed', list, answer)
    .then((value) => { listWorked('feed', list); return value; }, (caught) => (caught instanceof LoadError ? caught.status : caught));
  const fails = (status: number) => async () => { throw new LoadError(status, 'x'); };
  const works = async () => 'rows';
  assert.equal(await asks('needs you', fails(500)), 500, 'only failed');
  assert.equal(await asks('needs you', works), 'rows');
  let late!: (value: string) => void;
  const older = asks('needs you', () => new Promise((resolve) => { late = resolve; }));
  assert.equal(await asks('needs you', fails(403)), 403);
  late('rows');
  assert.equal(await older, 403, 'asked before the refusal');
  assert.equal(await asks('updates', works), 'rows');
  assert.equal(await asks('updates', fails(500)), 500);
  assert.equal(await asks('needs you', fails(500)), 403, 'its own rows are still the refused ones');
  assert.equal(await asks('needs you', async () => { throw new TypeError('no connection'); }), 403);
  assert.equal(await asks('needs you', works), 'rows');
  assert.equal(await asks('needs you', fails(500)), 500);
});

test('rows that stand together look like one card, and an approval is one of its own', () => {
  const cards = (rows: AttentionItem[]) => inCards(inListOrder(rows, [])).map(({ entry, approval, first, last }) => (approval ? entry.id : `${first ? '[' : ''}${entry.id}${last ? ']' : ''}`));
  const rows = [listed('a', 50), listed('b', 45), listed('b2', 44), waits('one', 40), listed('c', 10)];
  assert.deepEqual(cards(rows), ['[a', 'b', 'b2]', 'approval:one', '[c]']);
  assert.deepEqual(cards(rows.filter((one) => one.id !== 'i-one')), ['[a', 'b', 'b2', 'c]']);
  assert.deepEqual(cards([]), []);
});

test('only a 403 says there is no access', () => {
  assert.equal(isNoAccess(new LoadError(403, 'Forbidden')), true);
  for (const error of [new LoadError(500, 'x'), new LoadError(401, 'x'), new Error('403'), null, undefined]) assert.equal(isNoAccess(error), false);
});

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
test('the page, the bell, Settings and app history all say Notifications', () => {
  for (const [file, text] of [
    ['../app/(app)/inbox/page.tsx', /title="Notifications"/],
    ['../components/notification-panel.tsx', /Open Notifications/],
    ['../app/(app)/settings/agent/page.tsx', /Notifications &gt; Needs you/],
    ['../components/modules/module-app-run-history.tsx', /Open Notifications/],
  ] as const) {
    const text169 = /in your Inbox|Open Inbox|Review in Inbox|>Inbox &gt;|Could not load Inbox|Inbox lanes|^\s*Inbox\s*$/m;
    assert.match(source(file), text, file);
    assert.doesNotMatch(source(file), text169, file);
  }
});

test('a scheduled message that was not sent shows all its words, with its lines', () => {
  const body = `First line\n${'word '.repeat(1_900)}\nif a < b then **stop** END`;
  const notice = item({ kind: 'system', lane: 'updates', source_type: 'notification', link: null, title: 'Your scheduled message was not sent', body });
  const unsent = row({ ...notice, metadata: { scheduled_message_id: 's1' } });
  assert.ok(unsent.includes(body.replaceAll('<', '&lt;')), 'every word, as it was written');
  assert.match(unsent, /whitespace-pre-wrap/);
  assert.doesNotMatch(unsent, /line-clamp/);
  assert.match(row(notice), /line-clamp-2/, 'any other notice keeps its short preview');
});
