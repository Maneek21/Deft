/**
 * Where an agent's approval card sits (lib/approval-place.ts, 170 piece 32):
 * under the proposing agent's own message after the request, else under the
 * request, as the server hangs it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isDrawnChatMessage, nextPlacedUnder, placeActions, PLACE_WINDOW_MS, reservedReplies, type PlaceAction, type PlaceMessage, type PlacedUnder } from '../lib/approval-place';
import { roomActions } from '../hooks/use-room-receipts';
import type { AgentAction } from '../components/agent-action-card';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 9, 0) + minute * 60_000).toISOString();
const msg = (id: string, user: string, minute: number, extra: Partial<PlaceMessage> = {}): PlaceMessage =>
  ({ id, user_id: user, created_at: at(minute), parent_id: null, is_deleted: false, metadata: null, ...extra });
const act = (id: string, employee: string | null, minute: number): PlaceAction & AgentAction =>
  ({ id, action: 'create_task', params: {}, agent_employee_id: employee, created_at: at(minute) });
const NOTE_META = { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-scout', delivery_state: 'sent' };
const AGENTS = new Map([['e-scout', 'u-scout'], ['e-prism', 'u-prism']]);

/** Where each action is drawn: action id → message id, and every source kept. */
function place(messages: PlaceMessage[], byMessage: Record<string, AgentAction[]>, agents: ReadonlyMap<string, string> | null = AGENTS) {
  const placed = placeActions({ messages, actionsFor: (id) => byMessage[id], agentUserIds: agents });
  const where: Record<string, string> = {};
  const source: Record<string, string> = {};
  for (const [anchor, list] of placed) for (const { sourceId, action } of list) { where[action.id] = anchor; source[action.id] = sourceId; }
  return { where, source, placed };
}

test('a person asks, the agent replies, then the card: the card goes under the reply, and still names the request', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('note', 'u-defty', 0, { metadata: NOTE_META }), msg('reply', 'u-scout', 1)];
  const { where, source } = place(messages, { ask: [act('card', 'e-scout', 1)] });
  assert.equal(where.card, 'reply');
  assert.equal(source.card, 'ask', 'approving still names the message it was asked in');
});

test('the card arrives before the agent\'s reply: under the request, then under the reply once it exists', () => {
  const before = [msg('ask', 'u-nadia', 0), msg('note', 'u-defty', 0, { metadata: NOTE_META })];
  assert.equal(place(before, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
  assert.equal(place([...before, msg('reply', 'u-scout', 2)], { ask: [act('card', 'e-scout', 1)] }).where.card, 'reply');
});

test('no reply at all: under the request', () => {
  assert.equal(place([msg('ask', 'u-nadia', 0)], { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
});

test('two requests to the same agent back to back: each card under the reply that follows its own request, never both under the first', () => {
  const messages = [msg('ask1', 'u-nadia', 0), msg('ask2', 'u-nadia', 1), msg('reply1', 'u-scout', 2), msg('reply2', 'u-scout', 3)];
  const { where } = place(messages, { ask1: [act('card1', 'e-scout', 2)], ask2: [act('card2', 'e-scout', 3)] });
  assert.deepEqual(where, { card1: 'reply1', card2: 'reply2' });
  // Only the first has been answered so far: the second stays under its request.
  const answeredOnce = [msg('ask1', 'u-nadia', 0), msg('reply1', 'u-scout', 1), msg('ask2', 'u-nadia', 2)];
  assert.deepEqual(place(answeredOnce, { ask1: [act('card1', 'e-scout', 1)], ask2: [act('card2', 'e-scout', 3)] }).where, { card1: 'reply1', card2: 'ask2' });
});

test('two actions from one request share the agent\'s one reply', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('reply', 'u-scout', 1), msg('later', 'u-scout', 2)];
  const { placed } = place(messages, { ask: [act('a', 'e-scout', 1), act('b', 'e-scout', 1)] });
  assert.deepEqual(placed.get('reply')?.map((entry) => entry.action.id), ['a', 'b']);
  assert.equal(placed.get('later'), undefined);
});

test('two different agents: each card under its own agent\'s reply', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('prism-reply', 'u-prism', 1), msg('scout-reply', 'u-scout', 2)];
  const { where } = place(messages, { ask: [act('scout-card', 'e-scout', 2), act('prism-card', 'e-prism', 1)] });
  assert.deepEqual(where, { 'scout-card': 'scout-reply', 'prism-card': 'prism-reply' });
});

test('the agent\'s reply is deleted: back under the request', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('reply', 'u-scout', 1, { is_deleted: true })];
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
});

test('a thread: only the agent\'s replies in the same thread count', () => {
  const messages = [
    msg('ask', 'u-nadia', 0, { parent_id: 'root' }),
    msg('elsewhere', 'u-scout', 1, { parent_id: 'other-root' }),
    msg('top', 'u-scout', 1),
  ];
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
  const answered = [...messages, msg('in-thread', 'u-scout', 2, { parent_id: 'root' })];
  assert.equal(place(answered, { ask: [act('card', 'e-scout', 1)] }).where.card, 'in-thread');
});

test('an agent this viewer cannot map (a guest who cannot see it, the list not read yet, or the read failed): under the request', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('reply', 'u-scout', 1)];
  const byMessage = { ask: [act('card', 'e-scout', 1)] };
  assert.equal(place(messages, byMessage, new Map([['e-prism', 'u-prism']])).where.card, 'ask', 'not in this viewer\'s list');
  assert.equal(place(messages, byMessage, null).where.card, 'ask', 'not read, or failed');
  assert.equal(place(messages, { ask: [act('card', null, 1)] }).where.card, 'ask', 'no agent (Defty\'s own)');
});

test('never by name: a person whose name is the agent\'s does not take the card', () => {
  // Names are not part of the rule at all: only the user id from the agent list.
  const messages = [msg('ask', 'u-nadia', 0), { ...msg('lookalike', 'u-person-named-scout', 1), user_name: 'Scout' } as PlaceMessage];
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
});

test('notes never hold a card, nor does the request\'s own sender', () => {
  const messages = [msg('ask', 'u-scout', 0), msg('note', 'u-scout', 1, { metadata: NOTE_META }), msg('again', 'u-scout', 2)];
  // The agent asked in its own message: the card is already under its own message.
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
  const noted = [msg('ask', 'u-nadia', 0), msg('note', 'u-scout', 1, { metadata: NOTE_META })];
  assert.equal(place(noted, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
});

test(`a message far from the action's time (more than ${PLACE_WINDOW_MS / 60_000} minutes) does not take it`, () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('much-later', 'u-scout', 120)];
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
  const near = [msg('ask', 'u-nadia', 0), msg('soon', 'u-scout', 14)];
  assert.equal(place(near, { ask: [act('card', 'e-scout', 1)] }).where.card, 'soon');
});

test('a sent file names its action: the receipt goes under that file, whatever its time, and no other request takes it', () => {
  const file = (id: string, action: string, minute: number) => msg(id, 'u-prism', minute, { metadata: { is_agent_reply: true, subtype: 'agent_document', agent_action_id: action } });
  // Three pairs in one DM; each file arrives after its approval, the last one a day later.
  const messages = [
    msg('ask1', 'u-nadia', 0), file('file1', 'send1', 2),
    msg('ask2', 'u-nadia', 96), file('file2', 'send2', 98),
    msg('ask3', 'u-nadia', 400), file('file3', 'send3', 400 + 24 * 60),
  ];
  const { where } = place(messages, {
    ask1: [act('send1', 'e-prism', 1)], ask2: [act('send2', 'e-prism', 97)], ask3: [act('send3', 'e-prism', 401)],
  });
  assert.deepEqual(where, { send1: 'file1', send2: 'file2', send3: 'file3' });
  // Before the 4:15 PM file exists, its card stays under its request: never under an earlier pair's file.
  const { where: pending } = place(messages.slice(0, 5), { ask1: [act('send1', 'e-prism', 1)], ask2: [act('send2', 'e-prism', 97)], ask3: [act('send3', 'e-prism', 401)] });
  assert.deepEqual(pending, { send1: 'file1', send2: 'file2', send3: 'ask3' });
});

test('receipts and kept failed approvals follow the same anchor as the card', () => {
  const messages = [msg('ask', 'u-nadia', 0), msg('reply', 'u-scout', 1)];
  const pending = [act('waiting', 'e-scout', 1)];
  const receipt = { ...act('done', 'e-scout', 1), status: 'executed', approval_status: 'approved' };
  const failed = { ...act('failed', 'e-scout', 1), status: 'failed' };
  const actionsFor = (id: string) => (id === 'ask' ? roomActions(pending, [receipt], [failed]) : []);
  const placed = placeActions({ messages, actionsFor, agentUserIds: AGENTS });
  assert.deepEqual(placed.get('reply')?.map((entry) => [entry.action.id, entry.sourceId]), [['waiting', 'ask'], ['done', 'ask'], ['failed', 'ask']]);
  assert.equal(placed.get('ask'), undefined);
});

test('times unknown: list order decides "after"', () => {
  const messages = [msg('ask', 'u-nadia', 0, { created_at: null }), msg('reply', 'u-scout', 0, { created_at: null })];
  assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'reply');
  const earlier = [msg('reply', 'u-scout', 0, { created_at: null }), msg('ask', 'u-nadia', 0, { created_at: null })];
  assert.equal(place(earlier, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask');
});

// ---- Round 2 (council 1) ----

test('A. a silent first card: Scout raises A without a word, then answers the second request in words: A stays under its request, B goes under B\'s answer', () => {
  const messages = [msg('ask1', 'u-nadia', 0), msg('ask2', 'u-nadia', 3), msg('reply2', 'u-scout', 4)];
  // card A half a minute after its request; card B with Scout's words.
  const placed = placeActions({ messages, actionsFor: (id) => ({ ask1: [{ ...act('cardA', 'e-scout', 0), created_at: new Date(Date.parse(at(0)) + 30_000).toISOString() }], ask2: [act('cardB', 'e-scout', 4)] } as Record<string, AgentAction[]>)[id], agentUserIds: AGENTS });
  const where = Object.fromEntries([...placed].flatMap(([anchor, list]) => list.map((entry) => [entry.action.id, anchor])));
  assert.deepEqual(where, { cardA: 'ask1', cardB: 'reply2' });
});

test('A. dismissing the first of two answered cards (no kept row): the second stays under its own answer', () => {
  const messages = [msg('askA', 'u-nadia', 0), msg('askB', 'u-nadia', 1), msg('replyA', 'u-scout', 2), msg('replyB', 'u-scout', 3)];
  const both = place(messages, { askA: [act('a', 'e-scout', 2)], askB: [act('b', 'e-scout', 3)] }).where;
  assert.deepEqual(both, { a: 'replyA', b: 'replyB' });
  assert.deepEqual(place(messages, { askB: [act('b', 'e-scout', 3)] }).where, { b: 'replyB' }, 'A gone: B does not move to A\'s answer');
});

test('B. a message that names another action is never taken by a request, also when that action is not on this screen', () => {
  const file = msg('fileB', 'u-prism', 4, { metadata: { is_agent_reply: true, subtype: 'agent_document', agent_action_id: 'sendB', source_message_id: 'askB' } });
  const messages = [msg('askA', 'u-nadia', 0), msg('askB', 'u-nadia', 2), file];
  // B was approved first; its file came before its receipt was read, so only A is on screen.
  assert.deepEqual(place(messages, { askA: [act('sendA', 'e-prism', 3)] }).where, { sendA: 'askA' });
  // Both orders of the two reads.
  assert.deepEqual(place(messages, { askA: [act('sendA', 'e-prism', 3)], askB: [act('sendB', 'e-prism', 3)] }).where, { sendA: 'askA', sendB: 'fileB' });
});

test('C. a request\'s actions share the message that names one of them; a later request keeps its own answer', () => {
  const file = msg('file', 'u-prism', 2, { metadata: { is_agent_reply: true, subtype: 'agent_document', agent_action_id: 'send', source_message_id: 'ask' } });
  const messages = [msg('ask', 'u-nadia', 0), file, msg('ask2', 'u-nadia', 3), msg('reply2', 'u-prism', 4)];
  const { where } = place(messages, { ask: [act('send', 'e-prism', 1), act('task', 'e-prism', 1)], ask2: [act('task2', 'e-prism', 4)] });
  assert.deepEqual(where, { send: 'file', task: 'file', task2: 'reply2' });
});

test('E. the request is outside the loaded page, its file inside: the receipt shows under the file, named by the request', () => {
  const file = msg('file', 'u-prism', 60, { metadata: { is_agent_reply: true, subtype: 'agent_document', agent_action_id: 'send', source_message_id: 'old-ask' } });
  const receipt = { ...act('send', 'e-prism', 59), status: 'executed', approval_status: 'approved' };
  const lists: Record<string, AgentAction[]> = { 'old-ask': [receipt] };
  const placed = placeActions({ messages: [file, msg('later', 'u-nadia', 61)], actionsFor: (id) => lists[id], agentUserIds: AGENTS });
  assert.deepEqual(placed.get('file')?.map((entry) => [entry.action.id, entry.sourceId]), [['send', 'old-ask']]);
  // Not in the room's lists: nothing, as before. Another agent's file naming it: nothing.
  assert.equal(placeActions({ messages: [file], actionsFor: () => undefined, agentUserIds: AGENTS }).size, 0);
  const forged = msg('forged', 'u-scout', 60, { metadata: { agent_action_id: 'send', source_message_id: 'old-ask' } });
  assert.equal(placeActions({ messages: [forged], actionsFor: (id) => lists[id], agentUserIds: AGENTS }).size, 0);
  // A thread's parent draws its own: not again under the reply.
  assert.equal(placeActions({ messages: [file], actionsFor: (id) => lists[id], agentUserIds: AGENTS, shownElsewhere: new Set(['old-ask']) }).size, 0);
  // Once the older page is loaded, it is drawn once, under the file.
  const all = placeActions({ messages: [msg('old-ask', 'u-nadia', 58), file], actionsFor: (id) => lists[id], agentUserIds: AGENTS });
  assert.deepEqual([...all].map(([anchor, list]) => [anchor, list.map((entry) => entry.action.id)]), [['file', ['send']]]);
});

test('G1. rows chat does not draw (tool results, hidden) never hold a card', () => {
  for (const metadata of [{ kind: 'tool_result' }, { hidden: true }]) {
    const messages = [msg('ask', 'u-nadia', 0), msg('unseen', 'u-scout', 1, { metadata })];
    assert.equal(place(messages, { ask: [act('card', 'e-scout', 1)] }).where.card, 'ask', JSON.stringify(metadata));
  }
});

// ---- Round 3: a card that goes (dismissed or settled elsewhere) never moves a card still drawn ----

/** Astra's timeline, in seconds after 09:00: both requests, then answer A (4 s), card A (4.1 s), card B (5 s), answer B (8 s). */
const sec = (seconds: number) => new Date(Date.UTC(2026, 11, 16, 9, 0) + seconds * 1000).toISOString();
const ASTRA = [
  msg('askA', 'u-nadia', 0, { created_at: sec(0) }), msg('askB', 'u-nadia', 0, { created_at: sec(1) }),
  msg('replyA', 'u-scout', 0, { created_at: sec(4) }), msg('replyB', 'u-scout', 0, { created_at: sec(8) }),
];
const timed = (id: string, seconds: number) => ({ ...act(id, 'e-scout', 0), created_at: sec(seconds) });

/**
 * A room as SpaceChat and ThreadPanel keep it: each placement uses the messages that cards no longer listed still hold
 * (reservedReplies), then commits where each card was drawn (nextPlacedUnder). `messages` may grow between calls.
 */
function room() {
  let under: PlacedUnder = new Map();
  return (messages: PlaceMessage[], lists: Record<string, AgentAction[]>) => {
    const listed = new Set(Object.values(lists).flat().map((action) => action.id));
    const shown = new Set(messages.filter((message) => !message.is_deleted).map((message) => message.id));
    const placed = placeActions({ messages, actionsFor: (id: string) => lists[id], agentUserIds: AGENTS, reserved: reservedReplies(under, listed, shown) });
    under = nextPlacedUnder(placed, under, listed, shown);
    return Object.fromEntries([...placed].flatMap(([anchor, list]) => list.map((entry) => [entry.action.id, anchor])));
  };
}
function placeRemembering(place: ReturnType<typeof room>, lists: Record<string, AgentAction[]>) {
  return place(ASTRA, lists);
}

test('Round 3. Astra\'s timeline: A is dismissed elsewhere; B stays under its own answer and A is not drawn', () => {
  const seen = room();
  assert.deepEqual(placeRemembering(seen, { askA: [timed('a', 4.1)], askB: [timed('b', 5)] }), { a: 'replyA', b: 'replyB' });
  // A goes from the lists. A keeps the answer it was drawn under; without that B would take it (1 s from B's card, against 3 s).
  assert.deepEqual(placeRemembering(seen, { askB: [timed('b', 5)] }), { b: 'replyB' });
  // Read again and again: it stays.
  assert.deepEqual(placeRemembering(seen, { askB: [timed('b', 5)] }), { b: 'replyB' });
});

test('Round 3. the mirror: B is dismissed elsewhere; A stays under its own answer', () => {
  const seen = room();
  assert.deepEqual(placeRemembering(seen, { askA: [timed('a', 4.1)], askB: [timed('b', 5)] }), { a: 'replyA', b: 'replyB' });
  assert.deepEqual(placeRemembering(seen, { askA: [timed('a', 4.1)] }), { a: 'replyA' });
});

test('Round 3. a card that comes back is drawn again where it was; one never listed claims nothing', () => {
  const seen = room();
  placeRemembering(seen, { askA: [timed('a', 4.1)], askB: [timed('b', 5)] });
  placeRemembering(seen, { askB: [timed('b', 5)] });
  assert.deepEqual(placeRemembering(seen, { askA: [timed('a', 4.1)], askB: [timed('b', 5)] }), { a: 'replyA', b: 'replyB' });
  // A fresh room that only ever saw B: B takes the nearest answer, as before.
  assert.deepEqual(placeRemembering(room(), { askB: [timed('b', 5)] }), { b: 'replyA' });
});

// ---- Round 4 (R3-1): only the answer a card was drawn under is kept for it ----

test('Round 4. Astra\'s sequence, messages arriving over time: A waits without a word and is dismissed; B\'s request, Scout\'s answer and B\'s card come: B is under that answer, as in a fresh view', () => {
  const place = room();
  const askA = msg('askA', 'u-nadia', 0, { created_at: sec(0) });
  const askB = msg('askB', 'u-nadia', 0, { created_at: sec(6) });
  const replyB = msg('replyB', 'u-scout', 0, { created_at: sec(7) });
  const a = timed('a', 2), b = timed('b', 14);
  assert.deepEqual(place([askA], { askA: [a] }), { a: 'askA' }, 'A waits under its request');
  assert.deepEqual(place([askA], {}), {}, 'A is dismissed');
  assert.deepEqual(place([askA, askB], {}), {});
  assert.deepEqual(place([askA, askB, replyB], {}), {});
  const live = place([askA, askB, replyB], { askB: [b] });
  const fresh = placeActions({ messages: [askA, askB, replyB], actionsFor: (id) => ({ askB: [b] } as Record<string, AgentAction[]>)[id], agentUserIds: AGENTS });
  assert.deepEqual(live, { b: 'replyB' }, 'A was never under an answer, so it holds none: B takes the only one (A was 5 s from it, B 7 s)');
  assert.deepEqual(live, Object.fromEntries([...fresh].flatMap(([anchor, list]) => list.map((entry) => [entry.action.id, anchor]))), 'the same as a fresh view');
});

test('Round 4. a card that has gone keeps its answer only while that answer is shown; once it is deleted the hold ends and passes to no one', () => {
  const place = room();
  const lists = { askA: [timed('a', 4.1)], askB: [timed('b', 5)] };
  assert.deepEqual(place(ASTRA, lists), { a: 'replyA', b: 'replyB' });
  assert.deepEqual(place(ASTRA, { askB: [timed('b', 5)] }), { b: 'replyB' }, 'A dismissed: its answer stays its own');
  // Scout's answer to A is deleted: A held only that one, so nothing is held now, and B stays where it is.
  const deleted = ASTRA.map((message) => (message.id === 'replyA' ? { ...message, is_deleted: true } : message));
  assert.deepEqual(place(deleted, { askB: [timed('b', 5)] }), { b: 'replyB' });
  const under = new Map([['a', { messageId: 'replyA', sourceId: 'askA' }]]);
  const shown = new Set(deleted.filter((message) => !message.is_deleted).map((message) => message.id));
  assert.deepEqual([...reservedReplies(under, new Set(['b']), shown)], [], 'a deleted answer is held by no one');
  assert.deepEqual([...nextPlacedUnder(new Map(), under, new Set(['b']), shown)], [], 'and the hold is dropped');
});

// ---- Round 5 (R4-1): a card that has gone keeps its answer from other requests only; its sibling keeps sharing it ----

/** Where each card is drawn in a fresh view of `messages` and `lists`. */
function fresh(messages: PlaceMessage[], lists: Record<string, AgentAction[]>) {
  const placed = placeActions({ messages, actionsFor: (id) => lists[id], agentUserIds: AGENTS });
  return Object.fromEntries([...placed].flatMap(([anchor, list]) => list.map((entry) => [entry.action.id, anchor])));
}
const SIBLINGS = [msg('ask', 'u-nadia', 0), msg('reply', 'u-scout', 1)];
const sibX = act('x', 'e-scout', 1);
const sibY = act('y', 'e-scout', 1);

test('Round 5. one request, two cards under one answer: either one is dismissed, the other stays under the answer, read after read, as in a fresh view; it comes back to the same place', () => {
  for (const [gone, kept] of [[sibX, sibY], [sibY, sibX]] as const) {
    const place = room();
    assert.deepEqual(place(SIBLINGS, { ask: [sibX, sibY] }), { x: 'reply', y: 'reply' }, 'both under the answer');
    const live = place(SIBLINGS, { ask: [kept] });
    assert.deepEqual(live, { [kept.id]: 'reply' }, `${gone.id} dismissed: ${kept.id} keeps the answer they shared`);
    assert.deepEqual(live, fresh(SIBLINGS, { ask: [kept] }), 'the same as a fresh view');
    assert.deepEqual(place(SIBLINGS, { ask: [kept] }), { [kept.id]: 'reply' }, 'read again');
    assert.deepEqual(place(SIBLINGS, { ask: [sibX, sibY] }), { x: 'reply', y: 'reply' }, `${gone.id} listed again`);
  }
});

test('Round 5. one is approved: in the gap before its receipt is listed, and after, the sibling never leaves the answer', () => {
  const place = room();
  assert.deepEqual(place(SIBLINGS, { ask: [sibX, sibY] }), { x: 'reply', y: 'reply' });
  assert.deepEqual(place(SIBLINGS, { ask: [sibY] }), { y: 'reply' }, 'x in neither list');
  assert.deepEqual(place(SIBLINGS, { ask: [sibY] }), { y: 'reply' }, 'read again');
  assert.deepEqual(place(SIBLINGS, { ask: [sibY, sibX] }), { x: 'reply', y: 'reply' }, 'x listed as a receipt: under the answer too');
});

test('Round 5. a later request still cannot take the answer a gone card holds, also while that card\'s sibling is listed', () => {
  const place = room();
  const x = timed('x', 4.1), y = timed('y', 4.1);
  assert.deepEqual(place(ASTRA, { askA: [x, y] }), { x: 'replyA', y: 'replyA' });
  // x is dismissed; then B's card is listed, nearer to answer A (0.05 s) than y is (0.1 s). Answer A is A's request's.
  const b = timed('b', 4.05);
  assert.deepEqual(place(ASTRA, { askA: [y], askB: [b] }), { y: 'replyA', b: 'replyB' });
  assert.deepEqual(place(ASTRA, { askA: [y], askB: [b] }), { y: 'replyA', b: 'replyB' }, 'read again');
  // y goes too: answer A is still A's request's; B does not take it.
  assert.deepEqual(place(ASTRA, { askB: [b] }), { b: 'replyB' });
});

test('a line about a request that Deft took away is not drawn; a message a person deleted still is', () => {
  assert.equal(isDrawnChatMessage(msg('line', 'u-defty', 0, { metadata: NOTE_META })), true);
  assert.equal(isDrawnChatMessage(msg('line', 'u-defty', 0, { metadata: { kind: 'system_note' }, is_deleted: true })), false);
  assert.equal(isDrawnChatMessage(msg('ask', 'u-nadia', 0, { is_deleted: true })), true);
});
