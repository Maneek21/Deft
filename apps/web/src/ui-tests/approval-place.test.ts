/**
 * 170, piece 32: an agent's approval card, its receipt and a kept failure sit
 * under the agent's own message, after the request and its delivery note:
 * request, note, the agent's message, card. While the agent has said nothing,
 * or this viewer cannot tell which user the agent is, the card stays under the
 * request. The real SpaceChat and chat page, drawn in happy-dom.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { agent, at, bundle, calls, file, human, mount, pause, row, until, type Mounted } from './settled-note-mount';

const SCOUT = { id: 'e-scout', user_id: 'u-scout', name: 'Scout', is_active: true, unhealthy: false };
const PRISM = { id: 'e-prism', user_id: 'u-prism', name: 'Prism', is_active: true, unhealthy: false };
const SENT_TO_SCOUT = 'Sent to Scout. They will reply here when they pick it up.';
const ASK_TEXT = '@Scout please make a task for the pricing answers that are still missing';
const REPLY_TEXT = 'I can add it to the launch project. Please check it first.';
const scoutNote = (parent: string | null) => row('c1', 'note', 'u-defty', 'Defty', 'agent', 30, SENT_TO_SCOUT,
  { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-scout', delivery_state: 'sent' }, parent);
const ask = (parent: string | null) => row('c1', 'ask', 'u-priya', 'Priya Shah', 'human', 30, ASK_TEXT, null, parent);
const reply = (parent: string | null) => row('c1', 'reply', 'u-scout', 'Scout', 'agent', 30, REPLY_TEXT, { is_agent_reply: true }, parent);
const CARD = {
  id: 'act-scout', message_id: 'ask', action: 'create_task', agent_employee_id: 'e-scout', employee_name: 'Scout', proposer: 'employee',
  params: { title: 'Collect the last three pricing answers', description: 'Create a task for the missing pricing answers', priority: 'p1' },
  approval_status: 'pending', approval_tier: 'quick', created_at: at(30),
  review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null,
};

const ROOM_ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
// Signed in, as the app is: what is decided here is kept for this session (lib/approval-decision.ts).
setActiveSessionCacheScope('mounted-session');
const { spaceId, spaceName, spaceType } = globalThis.__settled;
const spaces = [{ id: spaceId, name: spaceName, type: spaceType, description: null, topic: null, is_default: false }];
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: chatContext(spaces) }, createElement(SpaceChat, { spaceId, spaceName, spaceType }))));
`;

const PAGE_ENTRY = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
setActiveSessionCacheScope('mounted-session');
const spaces = [{ id: 'c1', name: 'beacon-2-launch', type: 'channel', description: null, topic: null, is_default: false }];
function Harness() {
  const [threadMessage, setThreadMessage] = useState(null);
  const [activeSpaceId, setActiveSpaceId] = useState('c1');
  const value = useMemo(() => chatContext(spaces, { activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, threadMessage, setThreadMessage }),
    [activeSpaceId, threadMessage]);
  return createElement(ChatContext.Provider, { value }, createElement(ChatPage));
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() }, createElement(Harness)));
`;

let roomCode = '';
let pageCode = '';
before(async () => { [roomCode, pageCode] = await Promise.all([bundle(ROOM_ENTRY), bundle(PAGE_ENTRY)]); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

type Answer = (method: string, bare: string) => unknown;
type Room = { history: object[]; pending: object[]; receipts?: object[]; agents: object[] | 'fail'; members?: object[]; answer?: Answer };

function openRoom(room: Room, space = { spaceId: 'c1', spaceName: 'beacon-2-launch', spaceType: 'channel' }, windowProps: Record<string, unknown> = {}) {
  const mounted = mount(roomCode, `http://127.0.0.1/chat?space=${space.spaceId}`, space, (method, bare) => {
    const own = room.answer?.(method, bare);
    if (own !== undefined) return own;
    if (bare === `/api/messages/${space.spaceId}`) return { body: { messages: room.history, next_cursor: null } };
    if (bare === '/api/agent/actions/pending-by-space') return { body: room.pending };
    if (bare === '/api/agent/actions/settled-by-space') return { body: room.receipts ?? [] };
    if (bare === '/api/agent-employees') return room.agents === 'fail' ? { status: 500, body: { error: 'Failed', code: 'INTERNAL_ERROR' } } : { body: room.agents };
    if (bare === `/api/spaces/${space.spaceId}/members` || bare === '/api/members') return { body: room.members ?? [human('u-priya', 'Priya Shah'), agent('u-scout', 'Scout')] };
    return undefined;
  }, windowProps);
  opened.push(mounted);
  return mounted;
}

/** The first text node holding `text`, as an element-less node for document order. */
function textAt(mounted: Mounted, text: string) {
  const walker = mounted.document.createTreeWalker(mounted.document.body, 4);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if ((node.textContent ?? '').includes(text)) return node;
  return null;
}
const marker = (mounted: Mounted, id: string) => mounted.document.querySelector(`[data-approval-place="${id}"]`);
const anchorOf = (mounted: Mounted, id: string) => marker(mounted, id)?.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null;
/** Each named thing is on screen, in this document order. */
function assertOrder(mounted: Mounted, things: Array<{ text: string } | { card: string } | { row: string }>, why: string) {
  const nodes = things.map((thing) => ('text' in thing ? textAt(mounted, thing.text)
    : 'card' in thing ? marker(mounted, thing.card) : mounted.document.querySelector(`[data-message-id="${thing.row}"]`)));
  nodes.forEach((node, index) => assert.ok(node, `${why}: ${JSON.stringify(things[index])} is shown`));
  for (let index = 1; index < nodes.length; index += 1) {
    assert.ok(nodes[index - 1]!.compareDocumentPosition(nodes[index]!) & 4, `${why}: ${JSON.stringify(things[index - 1])} comes before ${JSON.stringify(things[index])}`);
  }
}
/** The card right after its marker: the marker is never a box, and the card is drawn once. */
function assertOneCard(mounted: Mounted, id: string) {
  assert.equal(mounted.document.querySelectorAll(`[data-approval-place="${id}"]`).length, 1, `${id} is drawn once`);
  const next = marker(mounted, id)!.nextElementSibling;
  assert.ok(next && (next.hasAttribute('data-approval-card') || next.getAttribute('role') === 'status'), `${id}: the card follows its marker`);
  assert.equal(marker(mounted, id)!.getAttribute('data-approval-source'), 'ask', 'a decision still names the request');
}

const ASK_ = { text: ASK_TEXT };
const NOTE_ = { text: SENT_TO_SCOUT };
const REPLY_ = { text: REPLY_TEXT };
const CARD_ = { card: 'act-scout' };

test('a channel: the reply arrives over the socket after the card, and the card moves under it: request, note, reply, card', async () => {
  const mounted = openRoom({ history: [ask(null), scoutNote(null)], pending: [CARD], agents: [SCOUT] });
  await until(mounted, () => marker(mounted, 'act-scout') !== null && textAt(mounted, SENT_TO_SCOUT) !== null, 'the card and the note');
  // The room has Scout's action: the agent list is read now, before any word from Scout (round 2, G3).
  await until(mounted, () => calls(mounted, '/api/agent-employees') > 0, 'the agent list read before the reply');
  assert.equal(anchorOf(mounted, 'act-scout'), 'ask', 'no agent message yet: under the request, as before');
  assertOrder(mounted, [ASK_, CARD_, NOTE_], 'before the reply');

  mounted.window.__deftDeliver('message:new', reply(null));
  await until(mounted, () => anchorOf(mounted, 'act-scout') === 'reply', 'the card moves under Scout\'s reply');
  assertOrder(mounted, [ASK_, NOTE_, REPLY_, CARD_], 'after the reply');
  assertOneCard(mounted, 'act-scout');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('a reload with the request, the note, the reply and the card: the same order', async () => {
  const mounted = openRoom({ history: [ask(null), scoutNote(null), reply(null)], pending: [CARD], agents: [SCOUT] });
  await until(mounted, () => anchorOf(mounted, 'act-scout') === 'reply', 'the card under the reply');
  assertOrder(mounted, [ASK_, NOTE_, REPLY_, CARD_], 'on opening');
  assertOneCard(mounted, 'act-scout');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('the agent list not readable (a failed read): the card stays under the request', async () => {
  const mounted = openRoom({ history: [ask(null), scoutNote(null), reply(null)], pending: [CARD], agents: 'fail' });
  await until(mounted, () => marker(mounted, 'act-scout') !== null && textAt(mounted, REPLY_TEXT) !== null, 'card and reply');
  await until(mounted, () => (mounted.window.__deftApiCalls ?? []).some((call: { path: string }) => call.path === '/api/agent-employees'), 'the agent list was asked for');
  await pause(300);
  assert.equal(anchorOf(mounted, 'act-scout'), 'ask');
  assertOrder(mounted, [ASK_, CARD_, NOTE_, REPLY_], 'unmapped');
});

for (const sees of [true, false]) {
  test(`a guest ${sees ? 'who shares the channel with the agent: the card moves under its reply' : 'who cannot see the agent: the card stays under the request'}`, async () => {
    const mounted = openRoom({ history: [ask(null), scoutNote(null), reply(null)], pending: [CARD], agents: sees ? [SCOUT] : [] },
      undefined, { __deftTestUser: { role: 'guest' } });
    await until(mounted, () => marker(mounted, 'act-scout') !== null && textAt(mounted, REPLY_TEXT) !== null, 'card and reply');
    if (sees) {
      await until(mounted, () => anchorOf(mounted, 'act-scout') === 'reply', 'under the reply');
      assertOrder(mounted, [ASK_, NOTE_, REPLY_, CARD_], 'guest who sees Scout');
    } else {
      await until(mounted, () => (mounted.window.__deftApiCalls ?? []).some((call: { path: string }) => call.path === '/api/agent-employees'), 'the agent list was read');
      await pause(300);
      assert.equal(anchorOf(mounted, 'act-scout'), 'ask');
      assertOrder(mounted, [ASK_, CARD_, NOTE_, REPLY_], 'guest who cannot see Scout');
    }
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });
}

test('the thread panel: a request in a thread, the card, then the agent\'s reply in the thread: the card moves under it', async () => {
  const ROOT = { ...row('c1', 'root', 'u-priya', 'Priya Shah', 'human', 20, 'Pricing follow-ups for launch.'), reply_count: 3 };
  const thread = { replies: [ask('root'), scoutNote('root')] };
  const mounted = mount(pageCode, 'http://127.0.0.1/chat?space=c1&thread=root', {}, (_method, bare) => {
    if (bare === '/api/messages/c1') return { body: { messages: [ROOT], next_cursor: null } };
    if (bare === '/api/messages/root/thread') return { body: { parent: ROOT, replies: thread.replies } };
    if (bare === '/api/agent/actions/pending-by-space') return { body: [CARD] };
    if (bare === '/api/agent-employees') return { body: [SCOUT] };
    if (bare === '/api/spaces/c1/members' || bare === '/api/members') return { body: [human('u-priya', 'Priya Shah'), agent('u-scout', 'Scout')] };
    if (bare === '/api/spaces/c1') return { body: { id: 'c1', name: 'beacon-2-launch', type: 'channel' } };
    return undefined;
  });
  opened.push(mounted);
  await until(mounted, () => marker(mounted, 'act-scout') !== null && textAt(mounted, SENT_TO_SCOUT) !== null, 'the thread, its card and note');
  assertOrder(mounted, [ASK_, CARD_, NOTE_], 'before the reply');
  // A reply by Scout elsewhere (top level) does not take it.
  mounted.window.__deftDeliver('message:new', { ...reply(null), id: 'top-level-reply', content: 'Looking at the launch list now.' });
  await pause(300);
  assertOrder(mounted, [ASK_, CARD_, NOTE_], 'a reply outside the thread changes nothing');

  mounted.window.__deftDeliver('message:new', reply('root'));
  await until(mounted, () => {
    const card = marker(mounted, 'act-scout');
    const replyText = textAt(mounted, REPLY_TEXT);
    return Boolean(card && replyText && replyText.compareDocumentPosition(card) & 4 && textAt(mounted, SENT_TO_SCOUT)!.compareDocumentPosition(card) & 4);
  }, 'the card moves under Scout\'s reply in the thread');
  assertOrder(mounted, [ASK_, NOTE_, REPLY_, CARD_], 'after the reply, in the panel');
  assert.equal(mounted.document.querySelectorAll('[data-approval-place="act-scout"]').length, 1);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

// ---- The week-2 shape: a DM with one agent, three pairs, each file sent after its approval ----

const PRISM_SPACE = { spaceId: 'beacon', spaceName: 'Beacon • Nadia and Prism', spaceType: 'dm' };
const QUEUED_PRISM = 'Queued for Prism. Their runtime is offline; Deft will deliver this when it reconnects.';
const SENT_PRISM = 'Sent to Prism. They will reply here when they pick it up.';
const PAIRS = [
  { key: 'p1', hour: 9, minute: 35, note: QUEUED_PRISM },
  { key: 'p2', hour: 11, minute: 11, note: SENT_PRISM },
  { key: 'p3', hour: 16, minute: 15, note: QUEUED_PRISM },
];
type Pair = typeof PAIRS[number];
const when = (pair: Pair, plusMinutes: number) => new Date(Date.UTC(2026, 11, 9, pair.hour, pair.minute + plusMinutes)).toISOString();
const dmRow = (id: string, userId: string, name: string, kind: string, createdAt: string, content: string, metadata: object | null) => ({
  ...row('beacon', id, userId, name, kind, 0, content, metadata), created_at: createdAt,
});
const pairAsk = (pair: Pair) => dmRow(`${pair.key}-ask`, 'u-priya', 'Nadia', 'human', when(pair, 0), `@Prism send me this week's QA summary (${pair.key})`, null);
const pairNote = (pair: Pair) => dmRow(`${pair.key}-note`, 'u-defty', 'Defty', 'agent', when(pair, 0), pair.note,
  { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-prism', delivery_state: pair.note === SENT_PRISM ? 'sent' : 'queued' });
const pairFile = (pair: Pair) => ({
  ...dmRow(`${pair.key}-file`, 'u-prism', 'Prism', 'agent', when(pair, 2), `Week 2 QA summary (${pair.key})`,
    { is_agent_reply: true, subtype: 'agent_document', agent_action_id: `${pair.key}-send`, source_message_id: `${pair.key}-ask` }),
  file_ids: [`${pair.key}-f`], files: [{ id: `${pair.key}-f`, url: `/api/files/${pair.key}-f`, name: 'Beacon-week-2.md', type: 'text/markdown', size: 1200 }],
});
const receiptOf = (executedAt: string) => ({ approved_by_name: 'Nadia', ran_without_approval: false, executed_at: executedAt, undone_at: null,
  undone_by_name: null, can_undo: false, undo_until: null, handed_to_name: null });
const pairSend = (pair: Pair, finished: boolean) => ({
  id: `${pair.key}-send`, message_id: `${pair.key}-ask`, action: 'document_send', agent_employee_id: 'e-prism', employee_name: 'Prism', proposer: 'employee',
  params: { filename: 'Beacon-week-2.md', target: { user_id: 'u-priya' } }, created_at: when(pair, 1), approval_tier: 'full',
  // As settled-by-space lists a finished one: approved, run, with its receipt (and no `status`).
  ...(finished
    ? { approval_status: 'approved', executed_at: when(pair, 2), receipt: receiptOf(when(pair, 2)) }
    : { status: 'pending', approval_status: 'pending' }),
  review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null,
});
const PRISM_MEMBERS = [human('u-priya', 'Nadia'), agent('u-prism', 'Prism')];

test('week 2: while the 4:15 PM send waits, its card stays under its request; Prism\'s file arrives and it moves under the file; earlier receipts stay with their own files', async () => {
  const [p1, p2, p3] = PAIRS as [Pair, Pair, Pair];
  const mounted = openRoom({
    history: [pairAsk(p1), pairNote(p1), pairFile(p1), pairAsk(p2), pairNote(p2), pairFile(p2), pairAsk(p3), pairNote(p3)],
    pending: [pairSend(p3, false)], receipts: [pairSend(p2, true), pairSend(p1, true)], agents: [PRISM], members: PRISM_MEMBERS,
  }, PRISM_SPACE);
  await until(mounted, () => ['p1-send', 'p2-send', 'p3-send'].every((id) => marker(mounted, id) !== null)
    && anchorOf(mounted, 'p1-send') === 'p1-file' && anchorOf(mounted, 'p2-send') === 'p2-file', `the receipts under their files: ${['p1', 'p2', 'p3'].map((k) => anchorOf(mounted, `${k}-send`)).join()}`);
  assert.equal(anchorOf(mounted, 'p3-send'), 'p3-ask', 'no Prism message after the 4:15 PM request yet: the card stays under it');
  // (The note itself reads "Delivered to Prism." already: Prism's approval request answered it, piece 31.)
  assertOrder(mounted, [{ text: '(p3)' }, { card: 'p3-send' }, { row: 'p3-note' }], 'the waiting pair, today\'s place');

  mounted.window.__deftDeliver('message:new', pairFile(p3));
  await until(mounted, () => anchorOf(mounted, 'p3-send') === 'p3-file', 'the 4:15 PM card moves under Prism\'s file');
  for (const pair of PAIRS) assert.equal(anchorOf(mounted, `${pair.key}-send`), `${pair.key}-file`, `${pair.key}: under its own file`);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('week 2, reloaded with all three sends approved and sent: each receipt sits under its own pair\'s file, after the note', async () => {
  const mounted = openRoom({
    history: PAIRS.flatMap((pair) => [pairAsk(pair), pairNote(pair), pairFile(pair)]),
    pending: [], receipts: [...PAIRS].reverse().map((pair) => pairSend(pair, true)), agents: [PRISM], members: PRISM_MEMBERS,
  }, PRISM_SPACE);
  await until(mounted, () => PAIRS.every((pair) => anchorOf(mounted, `${pair.key}-send`) === `${pair.key}-file`),
    `each under its own file: ${PAIRS.map((pair) => anchorOf(mounted, `${pair.key}-send`)).join()}`);
  for (const pair of PAIRS) {
    const askNode = textAt(mounted, `send me this week's QA summary (${pair.key})`)!;
    const fileNode = textAt(mounted, `Week 2 QA summary (${pair.key})`)!;
    const noteRow = mounted.document.querySelector(`[data-message-id="${pair.key}-note"]`)!;
    assert.ok(askNode.compareDocumentPosition(noteRow) & 4 && noteRow.compareDocumentPosition(fileNode) & 4
      && fileNode.compareDocumentPosition(marker(mounted, `${pair.key}-send`)!) & 4, `${pair.key}: request, note, file, receipt`);
  }
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

// ---- Round 2 (council 1): a card in use does not move; real decisions on moved cards; a request outside the page ----

type Thread = { replies: object[]; pending: object[]; receipts: object[]; answer?: Answer };
const THREAD_ROOT = { ...row('c1', 'root', 'u-priya', 'Priya Shah', 'human', 20, 'Pricing follow-ups for launch.'), reply_count: 3 };

/** The chat page with the thread under `root` open; its lists are read from `thread` each time, so a test can change them. */
function openThread(thread: Thread) {
  const mounted = mount(pageCode, 'http://127.0.0.1/chat?space=c1&thread=root', {}, (method, bare) => {
    const own = thread.answer?.(method, bare);
    if (own !== undefined) return own;
    if (bare === '/api/messages/c1') return { body: { messages: [THREAD_ROOT], next_cursor: null } };
    if (bare === '/api/messages/root/thread') return { body: { parent: THREAD_ROOT, replies: thread.replies } };
    if (bare === '/api/agent/actions/pending-by-space') return { body: thread.pending };
    if (bare === '/api/agent/actions/settled-by-space') return { body: thread.receipts };
    if (bare === '/api/agent-employees') return { body: [SCOUT] };
    if (bare === '/api/spaces/c1/members' || bare === '/api/members') return { body: [human('u-priya', 'Priya Shah'), agent('u-scout', 'Scout')] };
    if (bare === '/api/spaces/c1') return { body: { id: 'c1', name: 'beacon-2-launch', type: 'channel' } };
    return undefined;
  });
  opened.push(mounted);
  return mounted;
}

type Where = 'chat' | 'thread';
/** A room (chat) or thread with the request, its note and Scout's waiting card; Scout has not answered yet unless `answered`. */
function openPlace(where: Where, lists: { pending: object[]; receipts: object[]; answer?: Answer }, answered = false) {
  const parent = where === 'chat' ? null : 'root';
  const history = [ask(parent), scoutNote(parent), ...(answered ? [reply(parent)] : [])];
  if (where === 'chat') {
    const room: Room = { history, pending: lists.pending, receipts: lists.receipts, agents: [SCOUT] };
    room.answer = (method, bare) => (bare === '/api/agent/actions/pending-by-space' ? { body: lists.pending }
      : bare === '/api/agent/actions/settled-by-space' ? { body: lists.receipts } : lists.answer?.(method, bare));
    return openRoom(room);
  }
  return openThread({ replies: history, get pending() { return lists.pending; }, get receipts() { return lists.receipts; }, answer: lists.answer } as Thread);
}
const replyRow = (where: Where) => reply(where === 'chat' ? null : 'root');

/** The card (or receipt, or kept failure) drawn right after its marker. */
const cardOf = (mounted: Mounted, id: string) => marker(mounted, id)?.nextElementSibling ?? null;
type Button = { textContent: string | null; disabled: boolean; isConnected: boolean; click(): void; focus(): void; blur(): void; getAttribute(name: string): string | null };
const primary = (mounted: Mounted, id: string): Button | null => (cardOf(mounted, id)?.querySelector('button.deft-btn-primary') as Button | null) ?? null;
const named = (mounted: Mounted, id: string, name: RegExp) =>
  ([...(cardOf(mounted, id)?.querySelectorAll('button') ?? [])] as Button[]).find((button) => name.test(button.textContent ?? '')) ?? null;
/** The card's marker comes after Scout's reply in the page (its place, in chat and in the thread panel). */
const underReply = (mounted: Mounted, id = 'act-scout') => {
  const text = textAt(mounted, REPLY_TEXT);
  const card = marker(mounted, id);
  return Boolean(text && card && text.compareDocumentPosition(card) & 4);
};
/** The person moves on to another control (a lost focus would go back to a receipt just pressed: ActionLine). */
function focusElsewhere(mounted: Mounted) {
  let other = mounted.document.getElementById('elsewhere');
  if (!other) {
    other = mounted.document.createElement('button');
    other.id = 'elsewhere';
    other.textContent = 'Elsewhere';
    mounted.document.body.appendChild(other);
  }
  other.focus();
}
/** The finished receipt drawn for `id`, when it shows one and nothing hides it. */
const receiptOn = (mounted: Mounted, id: string) => {
  const line = cardOf(mounted, id);
  const receipt = line?.querySelector('[data-action-receipt]') ?? null;
  return receipt && !line!.closest('[hidden]') ? receipt : null;
};
const enabledApprove = (mounted: Mounted, id: string) => {
  const button = primary(mounted, id);
  return Boolean(button && !button.disabled && !/^Review/.test(button.textContent ?? ''));
};
/** The approve and reject calls sent, as plain strings (the page's own array is from another realm). */
type Call = { method: string; path: string };
const apiCalls = (mounted: Mounted): Call[] => Array.from((mounted.window.__deftApiCalls ?? []) as Call[]);
const decisions = (mounted: Mounted): string[] => apiCalls(mounted)
  .filter((call) => call.method === 'POST' && /\/api\/agent\/actions\/.+\/(approve|reject)$/.test(call.path))
  .map((call) => String(call.path));
const DONE_CARD = { ...CARD, approval_status: 'approved', executed_at: at(31), result: { task_id: 't-1' }, receipt: receiptOf(at(31)) };
const APPROVED = { body: { success: true, status: 'approved', result: { task_id: 't-1' } } };

test('a task approval shows the current edit and waits for another click', async () => {
  const warning = 'This task was edited after this was proposed: the priority is now Low. Nothing was changed. Approve again to go ahead anyway.';
  const task = { ...CARD, action: 'task_update', params: { task_id: 't-1', patch: { priority: 'p0' } } };
  const lists: { pending: object[]; receipts: object[]; answer?: Answer } = { pending: [task], receipts: [] };
  let clicks = 0;
  lists.answer = (method, path) => {
    if (method !== 'POST' || !path.endsWith('/approve')) return undefined;
    if (++clicks === 1) return { status: 409, body: { error: warning, code: 'TASK_CHANGED', task_change_mark: 'current-edit' } };
    lists.pending = [];
    lists.receipts = [{ ...DONE_CARD, action: task.action, params: task.params }];
    return APPROVED;
  };
  const mounted = openPlace('chat', lists);
  await until(mounted, () => enabledApprove(mounted, task.id), 'the task proposal');
  primary(mounted, task.id)!.click();
  await until(mounted, () => Boolean(cardOf(mounted, task.id)?.textContent?.includes(warning)), 'the server warning');
  assert.equal(enabledApprove(mounted, task.id), true);
  assert.equal(decisions(mounted).length, 1);
  assert.equal(JSON.stringify(mounted.window.__deftLastPost), '{}');
  primary(mounted, task.id)!.click();
  await until(mounted, () => decisions(mounted).length === 2, 'the confirmed approval sent');
  assert.deepEqual(JSON.parse(JSON.stringify(mounted.window.__deftLastPost)), { task_change_mark: 'current-edit' });
  await until(mounted, () => receiptOn(mounted, task.id) !== null, 'the receipt for the confirmed change');
  assert.equal(enabledApprove(mounted, task.id), false);
  assert.equal(decisions(mounted).length, 2);
});

test('approval details name the proposer and requester in plain words', async () => {
  const task = { ...CARD, requested_by_name: 'Omar' };
  const mounted = openPlace('chat', { pending: [task], receipts: [] });
  await until(mounted, () => Boolean(named(mounted, task.id, /^Details$/)), 'the details button');
  named(mounted, task.id, /^Details$/)!.click();
  await until(mounted, () => named(mounted, task.id, /^Details$/)?.getAttribute('aria-expanded') === 'true', 'details open');
  const text = cardOf(mounted, task.id)!.textContent ?? '';
  assert.match(text, /Proposed by Scout, asked by Omar/);
  assert.doesNotMatch(text, /Source:|Proposed through MCP/);
});

test('nobody is said to have asked when the server says that nobody did', async () => {
  const task = { ...CARD, requested_by_name: 'Omar', asked: false };
  const mounted = openPlace('chat', { pending: [task], receipts: [] });
  await until(mounted, () => Boolean(named(mounted, task.id, /^Details$/)), 'the details button');
  named(mounted, task.id, /^Details$/)!.click();
  await until(mounted, () => named(mounted, task.id, /^Details$/)?.getAttribute('aria-expanded') === 'true', 'details open');
  const text = cardOf(mounted, task.id)!.textContent ?? '';
  assert.match(text, /Proposed by Scout/);
  assert.doesNotMatch(text, /asked by/);
});

for (const where of ['chat', 'thread'] as const) {
  test(`D. ${where}: Approve has focus when Scout's reply arrives: the card waits, focus stays on Approve; it moves once focus leaves`, async () => {
    const mounted = openPlace(where, { pending: [CARD], receipts: [] });
    await until(mounted, () => primary(mounted, 'act-scout') !== null, 'the card and its button');
    const button = primary(mounted, 'act-scout')!;
    button.focus();
    assert.equal(mounted.document.activeElement, button);
    mounted.window.__deftDeliver('message:new', replyRow(where));
    await until(mounted, () => textAt(mounted, REPLY_TEXT) !== null, 'the reply');
    await pause(500);
    assert.equal(underReply(mounted), false, 'in use: not moved');
    assert.equal(mounted.document.activeElement, button, 'focus stays on the same Approve');
    assert.ok(button.isConnected, 'the same button, not a new card');
    button.blur();
    await until(mounted, () => underReply(mounted), 'moved under the reply once focus left');
    assertOneCard(mounted, 'act-scout');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });

  test(`D. ${where}: details open when Scout's reply arrives: they stay open; the card moves once they are closed`, async () => {
    const mounted = openPlace(where, { pending: [CARD], receipts: [] });
    await until(mounted, () => named(mounted, 'act-scout', /^Details$/) !== null, 'the card');
    named(mounted, 'act-scout', /^Details$/)!.click();
    await until(mounted, () => named(mounted, 'act-scout', /^Details$/)?.getAttribute('aria-expanded') === 'true', 'details open');
    mounted.window.__deftDeliver('message:new', replyRow(where));
    await until(mounted, () => textAt(mounted, REPLY_TEXT) !== null, 'the reply');
    await pause(500);
    assert.equal(underReply(mounted), false, 'in use: not moved');
    assert.equal(named(mounted, 'act-scout', /^Details$/)?.getAttribute('aria-expanded'), 'true', 'details still open');
    named(mounted, 'act-scout', /^Details$/)!.click();
    focusElsewhere(mounted);
    await until(mounted, () => underReply(mounted), 'moved once the details closed');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });

  test(`D. ${where}: Approve pressed, the decision still out, when Scout's reply arrives: no Approve comes back, and the receipt ends under the reply`, async () => {
    let answerNow: (value: unknown) => void = () => {};
    const lists: { pending: object[]; receipts: object[]; answer?: Answer } = { pending: [CARD], receipts: [] };
    lists.answer = (method, bare) => (method === 'POST' && bare === '/api/agent/actions/act-scout/approve'
      ? new Promise((resolve) => { answerNow = resolve; }) : undefined);
    const mounted = openPlace(where, lists);
    await until(mounted, () => enabledApprove(mounted, 'act-scout'), 'the card, ready');
    primary(mounted, 'act-scout')!.click();
    await until(mounted, () => decisions(mounted).length === 1, 'the approval sent');
    mounted.window.__deftDeliver('message:new', replyRow(where));
    await until(mounted, () => textAt(mounted, REPLY_TEXT) !== null, 'the reply');
    await pause(500);
    assert.equal(underReply(mounted), false, 'a decision out: not moved');
    assert.equal(enabledApprove(mounted, 'act-scout'), false, 'no enabled Approve while it is out');
    // The server answers, and its lists now say it is done.
    lists.pending = [];
    lists.receipts = [DONE_CARD];
    answerNow(APPROVED);
    // Focus goes to the receipt's own status line, so it is not lost; that alone does not hold it (round 3, item 1).
    // Nothing else moves the focus: the receipt goes under the reply by itself.
    assert.equal(enabledApprove(mounted, 'act-scout'), false, 'no enabled Approve came back');
    await until(mounted, () => underReply(mounted) && receiptOn(mounted, 'act-scout') !== null, 'the receipt under the reply, hands-off');
    assert.equal(enabledApprove(mounted, 'act-scout'), false, 'no enabled Approve again');
    assertOneCard(mounted, 'act-scout');
    assert.deepEqual(decisions(mounted), ['/api/agent/actions/act-scout/approve']);
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });

  for (const decision of ['approve', 'reject'] as const) {
    test(`F. ${where}: ${decision === 'approve' ? 'Approve' : 'Dismiss'} pressed on a card under Scout's reply: the decision is for the request's action, and the card stays drawn once`, async () => {
      const lists: { pending: object[]; receipts: object[]; answer?: Answer } = { pending: [CARD], receipts: [] };
      lists.answer = (method, bare) => {
        if (method !== 'POST' || !bare.startsWith('/api/agent/actions/')) return undefined;
        lists.pending = [];
        if (decision === 'approve') lists.receipts = [DONE_CARD];
        return decision === 'approve' ? APPROVED : { body: { success: true, status: 'rejected' } };
      };
      const mounted = openPlace(where, lists, true);
      await until(mounted, () => underReply(mounted) && enabledApprove(mounted, 'act-scout'), 'the card under the reply');
      (decision === 'approve' ? primary(mounted, 'act-scout') : named(mounted, 'act-scout', /^Dismiss$/))!.click();
      await until(mounted, () => decisions(mounted).length === 1, 'the decision sent');
      assert.deepEqual(decisions(mounted), [`/api/agent/actions/act-scout/${decision}`]);
      await pause(600);
      assert.equal(enabledApprove(mounted, 'act-scout'), false, 'nothing to approve again');
      if (decision === 'approve') {
        await until(mounted, () => receiptOn(mounted, 'act-scout') !== null, 'the receipt');
        assert.ok(underReply(mounted), 'the receipt under the reply');
        assertOneCard(mounted, 'act-scout');
      } else {
        assert.ok(mounted.document.querySelectorAll('[data-approval-place="act-scout"]').length <= 1, 'never drawn twice');
      }
      assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
    });
  }
}

test('F. a kept failure on a card under Scout\'s thread reply stays there, named by the request, after the lists are read again', async () => {
  const lists: { pending: object[]; receipts: object[]; answer?: Answer } = { pending: [CARD], receipts: [] };
  const failed = { ...CARD, approval_status: 'approved', error: 'The launch project is archived.', decided_by_viewer: true };
  lists.answer = (method, bare) => {
    // The card reads the action again after a failure.
    if (method === 'GET' && bare === '/api/agent/actions/act-scout') return { body: failed };
    if (method !== 'POST' || bare !== '/api/agent/actions/act-scout/approve') return undefined;
    lists.pending = [];
    return { body: { status: 'failed', message: 'approved, but it did not complete', error: 'The launch project is archived.' } };
  };
  const mounted = openPlace('thread', lists, true);
  await until(mounted, () => underReply(mounted) && enabledApprove(mounted, 'act-scout'), 'the card under the reply');
  const pendingReads = () => apiCalls(mounted)
    .filter((call) => String(call.path).startsWith('/api/agent/actions/pending-by-space')).length;
  const before = pendingReads();
  primary(mounted, 'act-scout')!.click();
  await until(mounted, () => textAt(mounted, 'The launch project is archived.') !== null, 'the failure shown');
  await until(mounted, () => pendingReads() > before, 'the lists read again');
  await pause(600);
  assert.ok(textAt(mounted, 'The launch project is archived.'), 'still shown after the lists dropped it');
  assert.ok(underReply(mounted), 'under the reply');
  assertOneCard(mounted, 'act-scout');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

// ---- Round 3: the hold lets go after the decision (no focus is moved by the test) ----

const DONE_UNDO = { ...DONE_CARD, receipt: { ...receiptOf(at(31)), can_undo: true, undo_until: new Date(Date.now() + 3_600_000).toISOString() } };

for (const where of ['chat', 'thread'] as const) {
  for (const details of [true, false]) {
    test(`Round 3. ${where}: approved with Details ${details ? 'left open' : 'closed'}, then Scout's reply arrives: the receipt moves under it once idle, hands-off`, async () => {
      const lists: { pending: object[]; receipts: object[]; answer?: Answer } = { pending: [CARD], receipts: [] };
      lists.answer = (method, bare) => {
        if (method !== 'POST' || bare !== '/api/agent/actions/act-scout/approve') return undefined;
        lists.pending = [];
        lists.receipts = [DONE_CARD];
        return APPROVED;
      };
      const mounted = openPlace(where, lists);
      await until(mounted, () => enabledApprove(mounted, 'act-scout') && named(mounted, 'act-scout', /^Details$/) !== null, 'the card, ready');
      if (details) {
        named(mounted, 'act-scout', /^Details$/)!.click();
        await until(mounted, () => named(mounted, 'act-scout', /^Details$/)?.getAttribute('aria-expanded') === 'true', 'details open');
      }
      primary(mounted, 'act-scout')!.click();
      await until(mounted, () => receiptOn(mounted, 'act-scout') !== null, 'the receipt in the card\'s place');
      mounted.window.__deftDeliver('message:new', replyRow(where));
      await until(mounted, () => underReply(mounted) && receiptOn(mounted, 'act-scout') !== null, 'the receipt under the reply, with nothing moved by hand');
      assert.equal(enabledApprove(mounted, 'act-scout'), false, 'nothing to approve again');
      assertOneCard(mounted, 'act-scout');
      assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
    });
  }

  test(`Round 3. ${where}: focus on Undo in the receipt when Scout's reply arrives: it holds until focus leaves Undo`, async () => {
    const mounted = openPlace(where, { pending: [], receipts: [DONE_UNDO] });
    await until(mounted, () => named(mounted, 'act-scout', /^Undo task$/) !== null, 'the receipt with Undo');
    const undo = named(mounted, 'act-scout', /^Undo task$/)!;
    undo.focus();
    assert.equal(mounted.document.activeElement, undo);
    mounted.window.__deftDeliver('message:new', replyRow(where));
    await until(mounted, () => textAt(mounted, REPLY_TEXT) !== null, 'the reply');
    await pause(500);
    assert.equal(underReply(mounted), false, 'Undo has focus: not moved');
    assert.equal(mounted.document.activeElement, undo, 'focus stays on the same Undo');
    undo.blur();
    await until(mounted, () => underReply(mounted) && receiptOn(mounted, 'act-scout') !== null, 'moved under the reply once focus left Undo');
    assertOneCard(mounted, 'act-scout');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });
}

for (const where of ['chat', 'thread'] as const) {
  test(`Round 3. ${where}: a held card whose reply is deleted never leaves the page: it goes back under the request at once`, async () => {
    const mounted = openPlace(where, { pending: [CARD], receipts: [] }, true);
    await until(mounted, () => underReply(mounted) && enabledApprove(mounted, 'act-scout'), 'the card under the reply');
    primary(mounted, 'act-scout')!.focus();
    mounted.window.__deftDeliver('message:deleted', { id: 'reply', space_id: 'c1' });
    // Sampled through the hold's release time: one card on the page every time.
    const counts: number[] = [];
    for (let tick = 0; tick < 40; tick += 1) {
      counts.push(mounted.document.querySelectorAll('[data-approval-place="act-scout"]').length);
      await pause(10);
    }
    assert.ok(counts.every((count) => count === 1), `one card all along: ${counts.join(',')}`);
    await until(mounted, () => !underReply(mounted) && marker(mounted, 'act-scout') !== null, 'under the request');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });
}

/** Approve the card for `id`, through a review or confirm step if the card asks for one. */
async function approveCard(mounted: Mounted, id: string) {
  for (let step = 0; step < 8; step += 1) {
    const dialog = mounted.document.querySelector('[role="alertdialog"], [role="dialog"]');
    if (dialog) { ([...dialog.querySelectorAll('button')] as Button[]).pop()?.click(); return; }
    const button = primary(mounted, id);
    if (!button || button.disabled) { await pause(150); continue; }
    const review = /^Review/.test(button.textContent ?? '');
    button.click();
    await pause(review ? 700 : 200);
    if (!review && decisions(mounted).length > 0) return;
  }
  assert.fail(`could not approve ${id}: ${cardOf(mounted, id)?.textContent}`);
}

test('F. week 2 live: the 4:15 PM send is approved, its file arrives: the receipt shows under the file and nothing waits; after a reload the same', async () => {
  const [p1, p2, p3] = PAIRS as [Pair, Pair, Pair];
  const room: Room = {
    history: [pairAsk(p1), pairNote(p1), pairFile(p1), pairAsk(p2), pairNote(p2), pairFile(p2), pairAsk(p3), pairNote(p3)],
    pending: [pairSend(p3, false)], receipts: [pairSend(p2, true), pairSend(p1, true)], agents: [PRISM], members: PRISM_MEMBERS,
  };
  room.answer = (method, bare) => {
    if (bare === '/api/agent/actions/pending-by-space') return { body: room.pending };
    if (bare === '/api/agent/actions/settled-by-space') return { body: room.receipts };
    if (method !== 'POST' || bare !== '/api/agent/actions/p3-send/approve') return undefined;
    room.pending = [];
    room.receipts = [pairSend(p3, true), ...room.receipts!];
    return { body: { success: true, status: 'approved', result: { message_id: 'p3-file' } } };
  };
  const mounted = openRoom(room, PRISM_SPACE);
  await until(mounted, () => marker(mounted, 'p3-send') !== null && anchorOf(mounted, 'p2-send') === 'p2-file', 'the waiting card and the receipts');
  await approveCard(mounted, 'p3-send');
  await until(mounted, () => decisions(mounted).includes('/api/agent/actions/p3-send/approve'), 'approved');
  mounted.window.__deftDeliver('message:new', pairFile(p3));
  // Each file row ends with the visible receipt of its own finished send: not a busy, unknown or failed line.
  const shown = (m: Mounted) => PAIRS.every((pair) => anchorOf(m, `${pair.key}-send`) === `${pair.key}-file`
    && /^Prism sent a file\b.*\bNadia approved\b/.test(receiptOn(m, `${pair.key}-send`)?.textContent ?? ''));
  await until(mounted, () => shown(mounted), `each receipt under its own file: ${PAIRS.map((pair) => `${anchorOf(mounted, `${pair.key}-send`)}: ${cardOf(mounted, `${pair.key}-send`)?.textContent}`).join(' | ')}`);
  assert.equal(enabledApprove(mounted, 'p3-send'), false, 'nothing waits');
  assert.equal(mounted.document.querySelector('[data-approval-card]'), null, 'no waiting card is left');
  assert.equal(mounted.document.querySelectorAll('[data-approval-place="p3-send"]').length, 1);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));

  const reloaded = openRoom({ history: PAIRS.flatMap((pair) => [pairAsk(pair), pairNote(pair), pairFile(pair)]), pending: [],
    receipts: room.receipts!, agents: [PRISM], members: PRISM_MEMBERS }, PRISM_SPACE);
  await until(reloaded, () => shown(reloaded), 'after a reload, each receipt under its own file');
  assert.equal(enabledApprove(reloaded, 'p3-send'), false);
  assert.equal(reloaded.document.querySelector('[data-approval-card]'), null, 'no waiting card after the reload');
  assert.equal(reloaded.problems.length, 0, reloaded.problems.join('\n'));
});

test('E. a reload where the request is older than the loaded page and its file is in it: the receipt shows under the file', async () => {
  const p3 = PAIRS[2]!;
  const mounted = openRoom({ history: [pairFile(p3), dmRow('later', 'u-priya', 'Nadia', 'human', when(p3, 5), 'Thanks, got it.', null)],
    pending: [], receipts: [pairSend(p3, true)], agents: [PRISM], members: PRISM_MEMBERS }, PRISM_SPACE);
  await until(mounted, () => anchorOf(mounted, 'p3-send') === 'p3-file' && cardOf(mounted, 'p3-send')?.getAttribute('role') === 'status', 'the receipt under the file');
  assert.equal(marker(mounted, 'p3-send')!.getAttribute('data-approval-source'), 'p3-ask', 'named by its request');
  assert.equal(mounted.document.querySelectorAll('[data-approval-place="p3-send"]').length, 1);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

// ---- Round 4: the laptop film's room (the seed's finished post, a waiting post, Defty's answer), then a new card ----

const FIN = { id: 'act-fin', message_id: 'ask1', action: 'send_message', agent_employee_id: 'e-scout', employee_name: 'Scout', proposer: 'employee',
  params: { target: { space_id: 'c1' }, content: 'Reminder for the launch team: pricing answers are due tomorrow at noon.' }, approval_tier: 'quick', created_at: at(12),
  approval_status: 'approved', executed_at: at(12), result: { message_id: 'posted' }, receipt: receiptOf(at(12)) };
const POST = { id: 'act-post', message_id: 'ask0', action: 'send_message', agent_employee_id: 'e-scout', employee_name: 'Scout', proposer: 'employee',
  params: { target: { space_id: 'c1' }, content: 'Question for Larkspur Health: which day this week can you confirm the Team plan?' }, approval_tier: 'quick',
  approval_status: 'pending', status: 'pending', created_at: at(19), review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null };
const FILM_HISTORY = [
  row('c1', 'ask1', 'u-priya', 'Priya Shah', 'human', 10, '@Scout which beta teams have not answered the pricing question yet?'),
  row('c1', 's1', 'u-scout', 'Scout', 'agent', 11, 'Three teams have not answered yet.', { is_agent_reply: true }),
  row('c1', 'posted', 'u-scout', 'Scout', 'agent', 12, 'Reminder for the launch team: pricing answers are due tomorrow at noon.', { agent_action_id: 'act-fin', source_message_id: 'ask1' }),
  row('c1', 'ask0', 'u-priya', 'Priya Shah', 'human', 19, '@Scout please ask Larkspur Health for a date. Show me the message first.'),
  row('c1', 's0', 'u-scout', 'Scout', 'agent', 19, 'The message is ready. I will post it when you approve.', { is_agent_reply: true }),
  row('c1', 'dask', 'u-priya', 'Priya Shah', 'human', 22, '@Defty what is still open before Wednesday?'),
  row('c1', 'dreply', 'u-defty', 'Defty', 'agent', 23, 'Three things are still open before Wednesday.'),
];

for (const order of ['reply first', 'card first'] as const) {
  test(`Round 4. the laptop film's room: a new request, Scout's answer and its card (${order}): the card shows under the answer`, async () => {
    const room: Room = { history: FILM_HISTORY, pending: [POST], receipts: [FIN], agents: [SCOUT] };
    room.answer = (method, bare) => (bare === '/api/agent/actions/pending-by-space' ? { body: room.pending }
      : bare === '/api/agent/actions/settled-by-space' ? { body: room.receipts } : undefined);
    const mounted = openRoom(room);
    await until(mounted, () => marker(mounted, 'act-post') !== null && marker(mounted, 'act-fin') !== null, 'the seeded card and receipt');
    const cardArrives = async () => {
      room.pending = [CARD, POST];
      mounted.window.__deftDeliver('attention:new', { source_type: 'agent_action', source_id: 'act-scout' });
    };
    mounted.window.__deftDeliver('message:new', ask(null));
    mounted.window.__deftDeliver('message:new', scoutNote(null));
    if (order === 'card first') {
      await cardArrives();
      await until(mounted, () => anchorOf(mounted, 'act-scout') === 'ask', 'the new card under its request before the answer');
    } else await pause(300);
    mounted.window.__deftDeliver('message:new', replyRow('chat'));
    if (order === 'reply first') { await pause(300); await cardArrives(); }
    await until(mounted, () => marker(mounted, 'act-scout') !== null, `the new card: ${[...mounted.document.querySelectorAll('[data-approval-place]')].map((m) => m.getAttribute('data-approval-place')).join()}`);
    await until(mounted, () => underReply(mounted), 'under Scout\'s answer');
    assert.equal(anchorOf(mounted, 'act-post'), 's0', 'the waiting post stays under its own answer');
    assertOneCard(mounted, 'act-scout');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });
}

// ---- Round 4 (R3-1): a card dismissed before it had an answer never takes a later request's only answer ----

/** Scout's card in `ask` at `minute`, waiting. */
const scoutCard = (id: string, ask: string, minute: number) => ({ ...CARD, id, message_id: ask, created_at: at(minute) });
const ASTRA_A = scoutCard('act-a', 'askA', 30);
const ASTRA_B = scoutCard('act-b', 'askB', 42);
const askRow = (id: string, minute: number, text: string) => row('c1', id, 'u-priya', 'Priya Shah', 'human', minute, `@Scout ${text}`);
const scoutRow = (id: string, minute: number, text: string) => row('c1', id, 'u-scout', 'Scout', 'agent', minute, text, { is_agent_reply: true });
const ASK_A = askRow('askA', 29, 'please add a task for the launch checklist');
const ASK_B = askRow('askB', 33, 'please add a task for the pricing answers');
const REPLY_B = scoutRow('replyB', 35, 'I can add the pricing task. Please check it first.');

test('Round 4. Astra\'s sequence, live: A waits without a word and is dismissed; then B is asked, Scout answers, B\'s card comes: it shows under that answer, as after a reload', async () => {
  const room: Room = { history: [ASK_A], pending: [ASTRA_A], agents: [SCOUT] };
  room.answer = (method, bare) => (bare === '/api/agent/actions/pending-by-space' ? { body: room.pending }
    : bare === '/api/agent/actions/settled-by-space' ? { body: [] } : undefined);
  const mounted = openRoom(room);
  await until(mounted, () => anchorOf(mounted, 'act-a') === 'askA', 'A under its request');
  // A is dismissed somewhere else: the lists no longer hold it.
  room.pending = [];
  mounted.window.__deftDeliver('attention:updated', { source_type: 'agent_action', source_id: 'act-a' });
  await until(mounted, () => marker(mounted, 'act-a') === null, 'A gone');
  mounted.window.__deftDeliver('message:new', ASK_B);
  mounted.window.__deftDeliver('message:new', REPLY_B);
  await until(mounted, () => textAt(mounted, 'I can add the pricing task.') !== null, 'Scout\'s answer');
  room.pending = [ASTRA_B];
  mounted.window.__deftDeliver('attention:new', { source_type: 'agent_action', source_id: 'act-b' });
  await until(mounted, () => marker(mounted, 'act-b') !== null, 'B\'s card');
  await until(mounted, () => anchorOf(mounted, 'act-b') === 'replyB', `B under Scout's answer, not ${anchorOf(mounted, 'act-b')}`);
  assert.equal(marker(mounted, 'act-a'), null, 'A is not drawn');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));

  const reloaded = openRoom({ history: [ASK_A, ASK_B, REPLY_B], pending: [ASTRA_B], agents: [SCOUT] });
  await until(reloaded, () => anchorOf(reloaded, 'act-b') === 'replyB', 'the same after a reload');
});

// ---- Round 5 (R4-1): two cards from one request share Scout's answer; when one goes, the other stays ----

const SIB_X = scoutCard('act-x', 'ask', 30);
const SIB_Y = scoutCard('act-y', 'ask', 30);
const DONE_X = { ...SIB_X, approval_status: 'approved', executed_at: at(31), result: { task_id: 't-1' }, receipt: receiptOf(at(31)) };

for (const where of ['chat', 'thread'] as const) {
  for (const how of ['dismissed', 'approved'] as const) {
    test(`Round 5. ${where}: two cards from one request under Scout's answer; one is ${how} elsewhere: the other never leaves the answer, live and after a reload`, async () => {
      const lists = { pending: [SIB_X, SIB_Y] as object[], receipts: [] as object[] };
      const mounted = openPlace(where, lists, true);
      await until(mounted, () => underReply(mounted, 'act-x') && underReply(mounted, 'act-y'), 'both cards under the answer');
      // Sampled from the change until the end: y is drawn under Scout's answer every time.
      const away: string[] = [];
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          if (!underReply(mounted, 'act-y')) away.push(marker(mounted, 'act-y') ? 'above the answer' : 'not drawn');
          await pause(10);
        }
      })();
      lists.pending = [SIB_Y];
      mounted.window.__deftDeliver('attention:updated', { source_type: 'agent_action', source_id: 'act-x' });
      await until(mounted, () => marker(mounted, 'act-x') === null, 'x leaves the waiting list');
      await pause(300);
      if (how === 'approved') {
        lists.receipts = [DONE_X];
        mounted.window.__deftDeliver('attention:updated', { source_type: 'agent_action', source_id: 'act-x' });
        await until(mounted, () => receiptOn(mounted, 'act-x') !== null, 'x\'s receipt');
        await pause(300);
      }
      sampling = false;
      await sampler;
      assert.deepEqual([...new Set(away)], [], 'y stays under the answer all along');
      if (how === 'approved') assert.ok(underReply(mounted, 'act-x'), 'x\'s receipt is under the answer too');
      assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));

      const reloaded = openPlace(where, { pending: [SIB_Y], receipts: how === 'approved' ? [DONE_X] : [] }, true);
      await until(reloaded, () => underReply(reloaded, 'act-y') && (how === 'dismissed' || underReply(reloaded, 'act-x')), 'the same after a reload');
    });
  }
}
