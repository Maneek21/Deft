/**
 * 170, piece 32: an agent's approval card, its receipt and a kept failure sit
 * under the agent's own message, after the request and its delivery note:
 * request, note, the agent's message, card. While the agent has said nothing,
 * or this viewer cannot tell which user the agent is, the card stays under the
 * request. The real SpaceChat and chat page, drawn in happy-dom.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { agent, at, bundle, file, human, mount, pause, row, until, type Mounted } from './settled-note-mount';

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
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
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
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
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

type Room = { history: object[]; pending: object[]; receipts?: object[]; agents: object[] | 'fail'; members?: object[] };

function openRoom(room: Room, space = { spaceId: 'c1', spaceName: 'beacon-2-launch', spaceType: 'channel' }, windowProps: Record<string, unknown> = {}) {
  const mounted = mount(roomCode, `http://127.0.0.1/chat?space=${space.spaceId}`, space, (_method, bare) => {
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
const pairSend = (pair: Pair, finished: boolean) => ({
  id: `${pair.key}-send`, message_id: `${pair.key}-ask`, action: 'document_send', agent_employee_id: 'e-prism', employee_name: 'Prism', proposer: 'employee',
  params: { filename: 'Beacon-week-2.md', target: { user_id: 'u-priya' } }, created_at: when(pair, 1), approval_tier: 'full',
  ...(finished
    ? { status: 'executed', approval_status: 'approved', executed_at: when(pair, 2) }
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
