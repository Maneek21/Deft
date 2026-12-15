// QA pass on 170 (piece 22a): the helpers behind the guest, Home and People fixes. Home's own screens are in home.test.tsx.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as shared from '@deft/shared';
import { canWriteMemoryScope } from '@deft/shared';
import { defaultWikiScope, newPageScopes } from '@/lib/wiki-write-scope';
import { selectionInList } from '@/lib/people-selection';
import { DEFTY_GUEST_NOTE, DEFTY_OPEN_FAILED, deftyOpenProblem, openDeftyDm, openDeftyDmOutcome } from '@/lib/quick-actions';
import {
  ROOM_APPROVALS_READ_OPTIONS, isRateLimitedRead, readRoomApprovals, resetRoomApprovalsReads, roomApprovalsErrorRetry,
  roomApprovalsReadError, roomApprovalsReadWorked, roomApprovalsRetryDelayMs, type Clock,
} from '@/lib/room-approvals-read';
import { invalidateRoomApprovals, PENDING_APPROVALS_KEY, ROOM_PENDING_APPROVALS_EVENT_DELAY_MS } from '@/hooks/use-room-pending-approvals-refresh';
import { attentionPreview } from '@/lib/attention-preview';
import { INBOX_COUNT_KEY, inboxCountsFrom, publishInboxCount } from '@/hooks/use-inbox-count';

// ───── Q14: Knowledge shows write actions by the rule the API enforces (W2-AI-001, @deft/shared) ─────

test('Q14: a guest may not write company (org) memory; their own and space pages they may', () => {
  assert.equal(canWriteMemoryScope('guest', 'org'), false);
  assert.equal(canWriteMemoryScope('guest', 'space'), true);
  assert.equal(canWriteMemoryScope('guest', 'user'), true);
  for (const role of ['owner', 'admin', 'member']) {
    for (const scope of ['org', 'space', 'user']) assert.equal(canWriteMemoryScope(role, scope), true, `${role} ${scope}`);
  }
  // A null or unknown role is not refused here; the API reads the caller's live role.
  assert.equal(canWriteMemoryScope(null, 'org'), true);
  // Round 2, point 11: only the rule is shared, not a second `isGuestRole` beside people-visibility-sql.ts's.
  assert.equal('isGuestRole' in shared, false);
  assert.equal('isGuestMemoryRole' in shared, false);
});

test('Q14: New starts in a scope the person may write: company for a member, their own for a guest', () => {
  assert.equal(defaultWikiScope('member'), 'org');
  assert.equal(defaultWikiScope('owner'), 'org');
  assert.equal(defaultWikiScope('guest'), 'user');
});

test('round 2, point 10: New offers no channel scope, which the form cannot fill, and no company scope to a guest', () => {
  assert.deepEqual(newPageScopes('member'), ['org', 'user']);
  assert.deepEqual(newPageScopes('owner'), ['org', 'user']);
  assert.deepEqual(newPageScopes('guest'), ['user']);
  for (const role of ['owner', 'admin', 'member', 'guest']) assert.ok(newPageScopes(role).includes(defaultWikiScope(role)), role);
});

// ───── Q11: Settings · People never keeps someone in the pane whom the list hides ─────

test('Q11: a selection the filter still shows is kept', () => {
  assert.equal(selectionInList('aria', ['kai', 'aria']), 'aria');
});

test('Q11: a filter that hides the selected person moves the pane to the first match, or clears it', () => {
  assert.equal(selectionInList('aria', ['scout', 'forge']), 'scout');
  assert.equal(selectionInList('aria', []), null);
  assert.equal(selectionInList(null, []), null);
});

// ───── Q15: Ask Defty for a guest ─────

const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const DEFTY = { id: 'u-defty', name: 'Defty', email: 'deft-agent@system.local', kind: 'agent' };

test('Q15: a guest\'s Ask Defty finds Defty by the workspace\'s Defty id: the member list hides every email but their own', async () => {
  // What GET /api/members answers a guest who shares a DM with Defty: Defty is listed, its email is not.
  const guestView = [{ ...DEFTY, email: null }, { id: 'u-guest', name: 'Gus Guest', email: 'gus@example.test', kind: 'human' }];
  const members = (list: unknown[]) => ({ get: async (path: string) => (path === '/api/members' ? json(list) : json({}, 404)) }) as never;
  const seen: string[] = [];
  const open = async (id: string) => { seen.push(id); return true; };
  assert.equal(await openDeftyDm(members(guestView), open), false, 'by email alone, a guest never finds Defty (the QA failure)');
  assert.equal(await openDeftyDm(members(guestView), open, 'u-defty'), true);
  assert.deepEqual(seen, ['u-defty'], 'the same DM the chat list opens');
  // A member, who sees emails, still finds Defty with or without the id.
  assert.equal(await openDeftyDm(members([DEFTY]), open, null), true);
});

// ───── Q15, round 2 (point 9): what a guest is told when Defty is not among the people they see ─────

test('round 2, point 9: a guest who shares no space with Defty is told how to reach it, not to try again', async () => {
  const members = (list: unknown[] | null) => ({ get: async () => (list ? json(list) : json({}, 500)) }) as never;
  const open = async () => true;
  const guestAlone = [{ id: 'u-guest', name: 'Gus Guest', email: 'gus@example.test', kind: 'human' }];
  assert.equal(await openDeftyDmOutcome(members(guestAlone), open, 'u-defty'), 'not_listed');
  assert.equal(deftyOpenProblem('not_listed', true), DEFTY_GUEST_NOTE);
  assert.match(DEFTY_GUEST_NOTE, /once a member adds them to a space/);
  // Anyone else, or a read that failed: trying again can help.
  assert.equal(deftyOpenProblem('not_listed', false), DEFTY_OPEN_FAILED);
  assert.equal(await openDeftyDmOutcome(members(null), open, 'u-defty'), 'failed');
  assert.equal(deftyOpenProblem('failed', true), DEFTY_OPEN_FAILED);
  assert.equal(await openDeftyDmOutcome(members([DEFTY]), open, 'u-defty'), 'opened');
  assert.equal(deftyOpenProblem('opened', true), null);
  assert.equal(await openDeftyDmOutcome(members([DEFTY]), async () => false, 'u-defty'), 'failed');
});

test('round 2, point 8: both composer menus ask for Defty by its id, as Home does', () => {
  const chat = readFileSync(new URL('../components/space-chat.tsx', import.meta.url), 'utf8');
  const ask = chat.slice(chat.indexOf('onAskDefty={'), chat.indexOf('spaceId={spaceId}', chat.indexOf('onAskDefty={')));
  assert.match(ask, /openDeftyDmOutcome\(api, openDmWith, deftyUserId\)/);
  assert.match(ask, /deftyOpenProblem\(outcome, user\?\.role === 'guest'\)/);
  // The composer has one handler for its two menus (phone sheet and desktop menu).
  const composer = readFileSync(new URL('../components/rich-composer.tsx', import.meta.url), 'utf8');
  assert.equal([...composer.matchAll(/Action\(onAskDefty\)/g)].length, 2);
});

// ───── Q01, round 2 (point 7): a preview drops Markdown marks, never the person's own characters ─────

test('round 2, point 7: previews keep signs, identifiers and lone tildes, and drop only Markdown marks', () => {
  assert.equal(attentionPreview('-15% on plan_A'), '-15% on plan_A');
  assert.equal(attentionPreview('snake_case_id is ready in ~5 min'), 'snake_case_id is ready in ~5 min');
  assert.equal(attentionPreview('**Daily standup** \u2014 **In progress:** ship the _notes_'), 'Daily standup \u2014 In progress: ship the notes');
  assert.equal(attentionPreview('## Standup\n- **Done:** the ~~old~~ new `flow`\n* Next: 2*3 rows'), 'Standup Done: the old new flow Next: 2*3 rows');
  assert.equal(attentionPreview('<p>-15% on <b>plan_A</b></p><ul><li>first</li></ul>'), '-15% on plan_A first');
  assert.equal(attentionPreview('> quoted __bold__ text, a [link](https://x.test) and ![a picture](p.png)'), 'quoted bold text, a link and a picture');
  assert.equal(attentionPreview(null), '');
  // Round 3, points 2 and 13: a code span's inside is literal, and a star between two words is a product, not emphasis.
  assert.equal(attentionPreview('Call `__init__` with *care*'), 'Call __init__ with care');
  assert.equal(attentionPreview('Set ``a`_b_`` and `**x**` then _done_'), 'Set a`_b_ and **x** then done');
  assert.equal(attentionPreview('2*3 and 4*5'), '2*3 and 4*5');
  assert.equal(attentionPreview('a *b* c, ***both***, it`s'), 'a b c, both, it`s');
  assert.equal(attentionPreview('`[x](y)` vs [x](y)'), '[x](y) vs x');
  assert.equal(attentionPreview('held \u0000 0 \u0000 `k`'), 'held 0 k');
});

// ───── Q17, round 2 (point 6): Home and the bell take Notifications' newer counts ─────

test('round 2, point 6: each Notifications read puts its counts in the shared count, without a read of its own', () => {
  const written: unknown[][] = [];
  const mutate = (...args: unknown[]) => { written.push(args); };
  // Marked seen: the unseen count falls, the open count stays.
  publishInboxCount({ needs_you: { count: 3, unseen: 1 } }, mutate as never);
  // Resolved: the open count falls too.
  publishInboxCount({ needs_you: { count: 2, unseen: 1 } }, mutate as never);
  assert.deepEqual(written, [
    [INBOX_COUNT_KEY, { unseen: 1, open: 3 }, { revalidate: false }],
    [INBOX_COUNT_KEY, { unseen: 1, open: 2 }, { revalidate: false }],
  ]);
  // An answer without counts changes nothing.
  publishInboxCount(undefined, mutate as never);
  assert.equal(written.length, 2);
  // Round 3, point 9: while the count's own read runs, nothing is written over it (SWR would drop that read).
  publishInboxCount({ needs_you: { count: 9, unseen: 9 } }, mutate as never, () => true);
  assert.equal(written.length, 2);
  publishInboxCount({ needs_you: { count: 1, unseen: 0 } }, mutate as never, () => false);
  assert.deepEqual(written[2], [INBOX_COUNT_KEY, { unseen: 0, open: 1 }, { revalidate: false }]);
  assert.deepEqual(inboxCountsFrom({ needs_you: { unseen: 4 } }), { unseen: 4, open: null });
});

// ───── Q06: a room's approval lists, read less often, never inside a Retry-After, never left stale ─────

function fakeClock() {
  let now = 0;
  let waits: { at: number; resolve: () => void }[] = [];
  let timers: { at: number; run: () => void }[] = [];
  const clock: Clock & { advance: (ms: number) => Promise<void>; pendingTimers: () => number } = {
    now: () => now,
    wait: (ms) => new Promise<void>((resolve) => { waits.push({ at: now + ms, resolve }); }),
    set: (run, ms) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clear: (timer) => { timers = timers.filter((t) => t !== timer); },
    async advance(ms) {
      now += ms;
      const dueWaits = waits.filter((w) => w.at <= now);
      waits = waits.filter((w) => w.at > now);
      dueWaits.forEach((w) => w.resolve());
      const dueTimers = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      dueTimers.forEach((t) => t.run());
      for (let i = 0; i < 20; i++) await Promise.resolve();
    },
    pendingTimers: () => timers.length,
  };
  return clock;
}
const limited = (seconds: string) => roomApprovalsReadError({ status: 429, headers: new Headers({ 'Retry-After': seconds }) }, 'pending actions');

test('Q06 (round 2, point 2): inside a Retry-After no room reads either list; then one read per room', async () => {
  const clock = fakeClock();
  clock.random = () => 0;
  resetRoomApprovalsReads(clock);
  const calls: string[] = [];
  const reader = (key: string, answer: () => Promise<unknown>) => () => { calls.push(key); return answer(); };
  const A = '/api/agent/actions/pending-by-space?space_id=a';
  const B = '/api/agent/actions/settled-by-space?space_id=b';
  // Refused, then read again once, quietly, after the Retry-After (170 retest): the list sees no error.
  const answers: Array<() => Promise<unknown>> = [async () => { throw limited('10'); }, async () => 'a0'];
  const first = readRoomApprovals(A, reader(A, () => answers.shift()!()), clock);
  await clock.advance(0);
  assert.deepEqual(calls, [A]);
  // Switching back to A twice, a focus, and an event re-reading B, all inside the ten seconds.
  const reads = [
    readRoomApprovals(A, reader(A, async () => 'a1'), clock),
    readRoomApprovals(A, reader(A, async () => 'a2'), clock),
    readRoomApprovals(B, reader(B, async () => 'b'), clock),
  ];
  await clock.advance(5_000);
  readRoomApprovals(A, reader(A, async () => 'a3'), clock).catch(() => undefined);
  await clock.advance(4_000);
  assert.deepEqual(calls, [A], 'nothing reached the server inside the Retry-After');
  await clock.advance(1_000);
  // A's asks joined its one read, which was tried again quietly; B read once.
  assert.equal(await first, 'a0');
  assert.deepEqual((await Promise.all(reads)), ['a0', 'a0', 'b']);
  assert.deepEqual(calls, [A, A, B], 'then one read per room');
  // A read after it reads at once.
  assert.equal(await readRoomApprovals(A, reader(A, async () => 'later'), clock), 'later');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 3, point 3): a read asked for during a Retry-After does not run in a tab hidden by its end', async () => {
  const clock = fakeClock();
  clock.random = () => 0;
  let isHidden = false;
  const watchers: (() => void)[] = [];
  const show = () => watchers.splice(0).forEach((resolve) => resolve());
  clock.hidden = () => isHidden;
  clock.whenVisible = () => new Promise<void>((resolve) => { watchers.push(resolve); });
  resetRoomApprovalsReads(clock);
  const calls: string[] = [];
  const reader = (key: string, answer: string) => () => { calls.push(key); return Promise.resolve(answer); };
  const A = '/api/agent/actions/pending-by-space?space_id=a';
  const B = '/api/agent/actions/settled-by-space?space_id=a';
  const answers: Array<() => Promise<string>> = [() => Promise.reject(limited('5')), () => Promise.resolve('a')];
  const first = readRoomApprovals(A, () => { calls.push(A); return answers.shift()!(); }, clock);
  await clock.advance(0);
  const pending = readRoomApprovals(A, reader(A, 'not read: joins the first'), clock);
  const settled = readRoomApprovals(B, reader(B, 'b'), clock);
  await clock.advance(2_000);
  // The tab is hidden before the Retry-After ends, and stays hidden well past it.
  isHidden = true;
  await clock.advance(60_000);
  assert.deepEqual(calls, [A], 'nothing read while hidden, the pending list nor the receipts, nor the quiet retry');
  // A focus while still hidden (SWR asks again) joins the read waiting for this room.
  const again = readRoomApprovals(A, reader(A, 'a2'), clock);
  await clock.advance(1_000);
  assert.deepEqual(calls, [A]);
  // Shown again: one read of each list.
  isHidden = false;
  show();
  assert.deepEqual(await Promise.all([first, pending, settled, again]), ['a', 'a', 'b', 'a']);
  assert.deepEqual([...calls].sort(), [A, A, B].sort());
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2, points 2 and 17): one retry per room, dropped once a read works, none from a hidden tab', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const runs: string[] = [];
  const visible = { isVisible: () => true };
  const key = '/api/agent/actions/pending-by-space?space_id=a';
  // Two failures in a row (a remount, an event) leave one retry, not two.
  roomApprovalsErrorRetry(limited('3'), key, visible, async () => { runs.push('first'); }, { retryCount: 1, dedupe: true }, clock);
  roomApprovalsErrorRetry(limited('3'), key, visible, async () => { runs.push('second'); }, { retryCount: 2, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 1);
  await clock.advance(5_000);
  assert.deepEqual(runs, ['second']);
  // A read that works meanwhile drops the retry.
  roomApprovalsErrorRetry(limited('3'), key, visible, async () => { runs.push('stale'); }, { retryCount: 1, dedupe: true }, clock);
  roomApprovalsReadWorked({}, key, undefined, clock);
  await clock.advance(5_000);
  assert.deepEqual(runs, ['second']);
  // A hidden tab spends nothing; SWR reads again on focus.
  roomApprovalsErrorRetry(limited('3'), key, { isVisible: () => false }, async () => { runs.push('hidden'); }, { retryCount: 1, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 0);
  let shown = true;
  roomApprovalsErrorRetry(limited('3'), key, { isVisible: () => shown }, async () => { runs.push('hidden later'); }, { retryCount: 1, dedupe: true }, clock);
  shown = false;
  await clock.advance(5_000);
  assert.deepEqual(runs, ['second']);
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2, point 3): a failure other than a 429 is read again however long it lasts, the wait capped', () => {
  const broken = roomApprovalsReadError({ status: 500, headers: new Headers() }, 'receipts');
  assert.equal(isRateLimitedRead(broken), false);
  for (const count of [1, 6, 9, 40]) {
    const wait = roomApprovalsRetryDelayMs(broken, count, () => 0.5);
    assert.ok(wait > 0 && wait <= 5_000 * 2 ** 8, `retry ${count}: ${wait} ms`);
  }
  // A 429 never before its Retry-After (honoured up to a minute).
  for (const count of [1, 2, 6, 20]) {
    const wait = roomApprovalsRetryDelayMs(limited('12'), count, () => 0);
    assert.ok(wait >= 12_000 && wait <= 61_000, `429 retry ${count}: ${wait} ms`);
  }
  assert.ok(roomApprovalsRetryDelayMs(roomApprovalsReadError({ status: 429, headers: new Headers() }, 'x'), 1, () => 0) >= 5_000);
  assert.equal(ROOM_APPROVALS_READ_OPTIONS.dedupingInterval, 20_000);
});

test('Q06 (round 2, point 1): an approval event or decision reaches every room this tab has read, once each', async () => {
  const timers: { run: () => void; ms: number }[] = [];
  const fake = { set: (run: () => void, ms: number) => { timers.push({ run, ms }); return timers.length; } };
  const keys = new Map<string, unknown>([
    ['/api/agent/actions/pending-by-space?space_id=a', {}], ['/api/agent/actions/settled-by-space?space_id=a', {}],
    ['/api/agent/actions/pending-by-space?space_id=b', {}], ['/api/attention?lane=needs_you&limit=1', {}], ['$inf$/api/attention', {}],
  ]);
  const mutated: string[] = [];
  invalidateRoomApprovals(keys, (key) => { mutated.push(key); }, fake);
  // An event and the decision that caused it, together: one re-read per room list.
  invalidateRoomApprovals(keys, (key) => { mutated.push(key); }, fake);
  // Three room lists and the viewer's whole queue (Home's hero, Needs you and agent card, round 3 point 1).
  assert.equal(timers.length, 4);
  assert.ok(timers.every((t) => t.ms === ROOM_PENDING_APPROVALS_EVENT_DELAY_MS));
  timers.splice(0).forEach((t) => t.run());
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(mutated.sort(), [
    '/api/agent/actions/pending', '/api/agent/actions/pending-by-space?space_id=a', '/api/agent/actions/pending-by-space?space_id=b',
    '/api/agent/actions/settled-by-space?space_id=a',
  ]);
  // The key re-read is the one Home's queue reads.
  const queue = readFileSync(new URL('../hooks/use-pending-approvals.ts', import.meta.url), 'utf8');
  assert.ok(queue.includes(`'${PENDING_APPROVALS_KEY}',`), 'usePendingApprovals reads PENDING_APPROVALS_KEY');
  // Each room let go once its re-read ran.
  timers.splice(0).forEach((t) => t.run());
});

// ───── Q23, round 2 (point 19): what "Include company memory" adds, and when it adds nothing ─────

test('round 2, point 19: with the toggle on and nothing from outside the channel, Knowledge says so', async () => {
  const { companyMemoryNote, hasPagesFromOutside, INCLUDE_COMPANY_MEMORY_HINT } = await import('@/lib/graph-company-memory');
  assert.match(INCLUDE_COMPANY_MEMORY_HINT, /company pages made from or citing this channel/);
  const own = [{ space_id: 'general' }, { space_id: 'general' }];
  const withCompany = [...own, { space_id: null }];
  assert.equal(hasPagesFromOutside(own, 'general'), false);
  assert.equal(hasPagesFromOutside(withCompany, 'general'), true);
  const note = (over: Partial<Parameters<typeof companyMemoryNote>[0]>) =>
    companyMemoryNote({ mode: 'space', includeOrg: true, nodes: own, spaceId: 'general', channelName: 'general', ...over });
  assert.equal(note({}), 'No company pages come from or cite #general.');
  assert.equal(note({ nodes: [] }), 'No company pages come from or cite #general.');
  assert.equal(note({ nodes: withCompany }), null, 'company pages came: nothing to say');
  assert.equal(note({ includeOrg: false }), null, 'off: nothing was asked for');
  assert.equal(note({ mode: 'org' }), null);
  assert.equal(note({ nodes: null }), null, 'not read yet');
  assert.equal(note({ channelName: null }), 'No company pages come from or cite this channel.');
  // Round 3, point 7: a graph at the route's page limit may be cut, so the line speaks of this view only.
  const { GRAPH_PAGE_LIMIT } = await import('@/lib/graph-company-memory');
  const full = Array.from({ length: GRAPH_PAGE_LIMIT }, () => ({ space_id: 'general' }));
  assert.equal(note({ nodes: full }), 'No company pages appear in this view of #general.');
  assert.equal(note({ nodes: full.slice(1) }), 'No company pages come from or cite #general.');
  assert.equal(note({ nodes: [...full, { space_id: null }] }), null);
});
