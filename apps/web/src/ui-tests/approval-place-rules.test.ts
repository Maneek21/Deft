/**
 * Where an agent's approval card sits (lib/approval-place.ts, 170 piece 32):
 * under the proposing agent's own message after the request, else under the
 * request, as the server hangs it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { placeActions, PLACE_WINDOW_MS, type PlaceAction, type PlaceMessage } from '../lib/approval-place';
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
