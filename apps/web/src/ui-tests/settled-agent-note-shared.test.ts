/**
 * Round 3 (170, piece 31). The real chat page, with SpaceChat, the Members
 * panel and ThreadPanel, in a one-to-one agent DM with a thread open.
 *
 * A: the header and the Members panel read the room's members in one
 *    sequence: the newest started read decides who the room holds, so an
 *    older one-agent answer never settles a note in a room the panel has
 *    already shown to hold two agents.
 * B: the agent ids the conversation's notes and the open thread's notes name
 *    are shared both ways: notes naming two agents across the two lists settle
 *    none, in either list; a closed thread stops counting; a conversation that
 *    goes away leaves no room behind it.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { ONE_AGENT, QUEUED, SETTLED, TWO_AGENTS, NOTE_META, bundle, calls, file, mount, pause, row, until, type Mounted } from './settled-note-mount';

const SENT = 'Sent to Forge. They will reply here when they pick it up.';
const FORGE_NOTE = NOTE_META;
const FLINT_NOTE = { ...NOTE_META, agent_employee_id: 'e-flint', delivery_state: 'sent' };

const ASK = row('d1', 'ask', 'u-priya', 'Priya Shah', 'human', 0, 'Forge, please draft the launch note.');
const NOTE = row('d1', 'note', 'u-defty', 'Defty', 'agent', 1, QUEUED, FORGE_NOTE);
const ROOT = { ...row('d1', 'root', 'u-priya', 'Priya Shah', 'human', 2, 'Launch plan for Friday.'), reply_count: 3 };
const REPLY = row('d1', 'reply', 'u-forge', 'Forge', 'agent', 45, 'Here is the draft.', { is_agent_reply: true });
const THREAD_ASK = row('d1', 'task', 'u-priya', 'Priya Shah', 'human', 3, 'Can you check the dates?', null, 'root');
const THREAD_NOTE = (meta: object) => row('d1', 'tnote', 'u-defty', 'Defty', 'agent', 4, SENT, { ...meta, delivery_state: 'sent' }, 'root');
const THREAD_REPLY = row('d1', 'treply', 'u-forge', 'Forge', 'agent', 30, 'Friday works.', { is_agent_reply: true }, 'root');

const ENTRY = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
const D1 = { id: 'd1', name: 'Forge', type: 'dm', description: null, topic: null, is_default: false };
function Harness() {
  // The layout's chat state: the page opens the thread named in the address.
  const [threadMessage, setThreadMessage] = useState(null);
  const [activeSpaceId, setActiveSpaceId] = useState('d1');
  // Taking the space away and back unmounts and remounts the conversation and its thread.
  const [spaces, setSpaces] = useState([D1]);
  globalThis.__settled.setSpaces = (on) => setSpaces(on ? [D1] : []);
  const value = useMemo(() => chatContext(spaces.length ? spaces : [D1], { spaces, activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, threadMessage, setThreadMessage }),
    [spaces, activeSpaceId, threadMessage]);
  return createElement(ChatContext.Provider, { value }, createElement(ChatPage));
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() }, createElement(Harness)));
`;

/** SpaceChat alone, told what it tells the page, and taken away on demand. */
const ROOM_ENTRY = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
const spaces = [{ id: 'd1', name: 'Forge', type: 'dm', description: null, topic: null, is_default: false }];
globalThis.__settled.rooms = [];
function Room() {
  const [shown, setShown] = useState(true);
  globalThis.__settled.show = setShown;
  return shown ? createElement(SpaceChat, { spaceId: 'd1', spaceName: 'Forge', spaceType: 'dm', onNoteRoom: (room) => globalThis.__settled.rooms.push(room) }) : null;
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: chatContext(spaces) }, createElement(Room))));
`;

let code = '';
let roomCode = '';
before(async () => { [code, roomCode] = await Promise.all([bundle(ENTRY), bundle(ROOM_ENTRY)]); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

type Server = {
  members: object[];
  /** How the next members reads answer, in turn: at once (absent), held, or failed. */
  next: Array<'hold' | 'fail'>;
  held: Array<() => void>;
  history: object[];
  thread: object[];
  /** The thread's reads (the page's and the panel's) wait until released. */
  holdThread: boolean;
  waitingThread: Array<() => void>;
  releaseThread: () => void;
  holdHistory: boolean;
  releaseHistory?: () => void;
};

function open(server: Partial<Server>, entry = code, url = 'http://127.0.0.1/chat?space=d1&thread=root') {
  const state: Server = {
    members: ONE_AGENT, next: [], held: [], history: [ASK, NOTE, ROOT], thread: [], holdThread: false, holdHistory: false, waitingThread: [],
    releaseThread() { state.holdThread = false; for (const go of state.waitingThread.splice(0)) go(); },
    ...server,
  };
  const mounted = mount(entry, url, {}, (_method, bare) => {
    if (bare === '/api/messages/d1') {
      const body = { messages: state.history, next_cursor: null };
      if (state.holdHistory) return new Promise((resolve) => { state.releaseHistory = () => resolve({ body }); });
      return { body };
    }
    if (bare === '/api/messages/root/thread') {
      const body = { parent: ROOT, replies: state.thread };
      if (state.holdThread) return new Promise((resolve) => { state.waitingThread.push(() => resolve({ body })); });
      return { body };
    }
    if (bare === '/api/spaces/d1/members') {
      // The answer is the list at the time of the request.
      const body = JSON.parse(JSON.stringify(state.members));
      const mode = state.next.shift();
      if (mode === 'fail') return { status: 500, body: { error: 'Failed to fetch space members', code: 'INTERNAL_ERROR' } };
      if (mode === 'hold') return new Promise((resolve) => { state.held.push(() => resolve({ body })); });
      return { body };
    }
    if (bare === '/api/members') return { body: TWO_AGENTS };
    if (bare === '/api/spaces/d1') return { body: { id: 'd1', name: 'Forge', type: 'dm' } };
    return undefined;
  });
  opened.push(mounted);
  return { ...mounted, server: state };
}

const settledCount = (mounted: Mounted) => mounted.document.querySelectorAll('[data-agent-note="settled"]').length as number;
/** The conversation's note: as written, settled, or not shown. */
const mainNote = (mounted: Mounted) => {
  const pill = mounted.document.querySelector('[data-message-id="note"] span.inline-block');
  if (!pill) return 'absent';
  return pill.getAttribute('data-agent-note') === 'settled' ? 'settled' : pill.textContent.trim() === QUEUED ? 'queued' : 'other';
};
/** The thread's note, told apart by its own words ("Sent to…"). */
const threadNote = (mounted: Mounted) => {
  const settledHere = settledCount(mounted) - (mainNote(mounted) === 'settled' ? 1 : 0);
  if (settledHere > 0) return 'settled';
  return mounted.document.body.textContent.includes(SENT) ? 'queued' : 'absent';
};
const both = (mounted: Mounted) => `${mainNote(mounted)} / ${threadNote(mounted)}`;
const membersButton = (mounted: Mounted) => mounted.document.querySelector('button[title="View members"]');

/** Every state the two notes pass through, frame by frame, from now on. */
function watch(mounted: Mounted) {
  const seen = new Set<string>();
  const look = () => { seen.add(both(mounted)); };
  const observer = new mounted.window.MutationObserver(look);
  observer.observe(mounted.document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  look();
  return { seen, stop: () => observer.disconnect() };
}

// ---- A: one member-read sequence for the header and the Members panel ----

test('A: the header\'s older one-agent answer, arriving after the Members panel\'s newer two-agent answer, settles neither note', async () => {
  // The header's first read is held while the DM has one agent.
  const mounted = open({ next: ['hold'], history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FORGE_NOTE), THREAD_REPLY] });
  await until(mounted, () => mainNote(mounted) !== 'absent' && threadNote(mounted) !== 'absent' && mounted.server.held.length === 1, 'both notes, and the header read held');
  assert.equal(both(mounted), 'queued / queued', 'no member list yet: both as written');

  // Flint joins; the Members panel opens and its read answers first, with two agents.
  mounted.server.members = TWO_AGENTS;
  await until(mounted, () => membersButton(mounted) !== null, 'the members button');
  membersButton(mounted).click();
  await until(mounted, () => calls(mounted, '/api/spaces/d1/members') === 2 && mounted.document.body.textContent.includes('Flint'), 'the panel lists Flint');
  await pause(200);
  assert.equal(both(mounted), 'queued / queued');

  // The header's older answer (one agent) arrives last.
  const frames = watch(mounted);
  mounted.server.held[0]!();
  await pause(400);
  frames.stop();
  assert.deepEqual([...frames.seen], ['queued / queued'], 'a DM that holds two agents never shows "Delivered"');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('A: the reverse order: the panel\'s older one-agent answer, arriving after the header\'s newer two-agent answer, settles neither note', async () => {
  const mounted = open({ history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FORGE_NOTE), THREAD_REPLY] });
  await until(mounted, () => both(mounted) === 'settled / settled', 'one agent: both notes settle');
  assert.equal(mounted.document.querySelector('[data-message-id="note"] span.inline-block').textContent.trim(), SETTLED);

  // The Members panel opens while the DM still has one agent; its read is held.
  mounted.server.next.push('hold');
  membersButton(mounted).click();
  await until(mounted, () => mounted.server.held.length === 1, 'the panel read is held');

  // Flint joins: the header (and the panel) read again and answer at once, with two agents.
  mounted.server.members = TWO_AGENTS;
  mounted.window.__deftDeliver('space:member_joined', { space_id: 'd1', user_id: 'u-flint' });
  await until(mounted, () => both(mounted) === 'queued / queued', 'two agents: both notes back to their words');

  // The panel's older answer (one agent) arrives last.
  const frames = watch(mounted);
  mounted.server.held[0]!();
  await pause(400);
  frames.stop();
  assert.deepEqual([...frames.seen], ['queued / queued']);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('A: a failed read by the Members panel, the newest, drops the list', async () => {
  const mounted = open({ history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FORGE_NOTE), THREAD_REPLY] });
  await until(mounted, () => both(mounted) === 'settled / settled', 'one agent: both notes settle');
  mounted.server.next.push('fail');
  membersButton(mounted).click();
  await until(mounted, () => both(mounted) === 'queued / queued', 'the newest read failed: both as written');
  assert.equal(mounted.problems.filter((problem) => !/500|Failed to fetch/.test(problem)).length, 0, mounted.problems.join('\n'));
});

// ---- B: note agent ids shared both ways between the conversation and the thread ----

test('B: a note naming Forge in the conversation and one naming Flint in the thread: a later reply from Forge settles neither (thread loads first)', async () => {
  const mounted = open({ holdHistory: true, thread: [THREAD_ASK, THREAD_NOTE(FLINT_NOTE)] });
  await until(mounted, () => threadNote(mounted) === 'queued', 'the thread and its note first');
  mounted.server.releaseHistory!();
  await until(mounted, () => mainNote(mounted) === 'queued' && calls(mounted, '/api/spaces/d1/members') >= 1, 'then the conversation');
  await pause(300);

  const frames = watch(mounted);
  mounted.window.__deftDeliver('message:new', REPLY);
  await until(mounted, () => mounted.document.body.textContent.includes(REPLY.content), 'Forge\'s reply shows');
  await pause(300);
  frames.stop();
  assert.deepEqual([...frames.seen], ['queued / queued'], 'two agents named across the lists: neither settles');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('B: the same, with the thread loading second, after Forge\'s reply is already in the conversation', async () => {
  const mounted = open({ holdThread: true, history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FLINT_NOTE)] });
  await until(mounted, () => mainNote(mounted) === 'settled', 'before the thread loads, only Forge is named: the note settles');
  mounted.server.releaseThread();
  await until(mounted, () => threadNote(mounted) !== 'absent', 'the thread loads');
  await until(mounted, () => mainNote(mounted) === 'queued', 'the thread names Flint: the conversation\'s note goes back to its words');
  await pause(300);
  assert.equal(both(mounted), 'queued / queued');

  // A later live reply from Forge changes nothing.
  mounted.window.__deftDeliver('message:new', { ...REPLY, id: 'reply-2', created_at: new Date(Date.UTC(2026, 11, 16, 10, 0)).toISOString() });
  await pause(300);
  assert.equal(both(mounted), 'queued / queued');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('B: once the thread closes, the conversation\'s note settles on Forge\'s reply again', async () => {
  const mounted = open({ history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FLINT_NOTE)] });
  await until(mounted, () => both(mounted) === 'queued / queued', 'two agents named: neither settles');
  await pause(200);
  const close = mounted.document.querySelector('button[aria-label="Close thread"]');
  assert.ok(close, 'the close button');
  close.click();
  await until(mounted, () => threadNote(mounted) === 'absent', 'the thread closes');
  await until(mounted, () => mainNote(mounted) === 'settled', 'only Forge is named again: the note settles');
  assert.equal(mounted.document.querySelector('[data-message-id="note"] span.inline-block').textContent.trim(), SETTLED);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('B: the conversation and its thread taken away and back, after Flint joined: no frame shows a settled note', async () => {
  const mounted = open({ history: [ASK, NOTE, ROOT, REPLY], thread: [THREAD_ASK, THREAD_NOTE(FORGE_NOTE), THREAD_REPLY] });
  await until(mounted, () => both(mounted) === 'settled / settled', 'one agent: both settle');
  mounted.window.__settled.setSpaces(false);
  await until(mounted, () => mainNote(mounted) === 'absent' && threadNote(mounted) === 'absent', 'both gone');
  mounted.server.members = TWO_AGENTS;
  const frames = watch(mounted);
  mounted.window.__settled.setSpaces(true);
  await until(mounted, () => mainNote(mounted) !== 'absent' && threadNote(mounted) !== 'absent', 'both back');
  await pause(400);
  frames.stop();
  assert.ok(![...frames.seen].some((state) => state.includes('settled')), `frames: ${[...frames.seen].join(', ')}`);
  assert.equal(both(mounted), 'queued / queued');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('B: a conversation that goes away tells the page it has no room any more', async () => {
  const mounted = open({ history: [ASK, NOTE, REPLY] }, roomCode, 'http://127.0.0.1/chat?space=d1');
  await until(mounted, () => mainNote(mounted) === 'settled', 'the note settles');
  const rooms = mounted.window.__settled.rooms as Array<{ agent: unknown } | null>;
  await until(mounted, () => Boolean(rooms.at(-1)?.agent), `the page is told the agent: ${JSON.stringify(rooms)}`);
  mounted.window.__settled.show(false);
  await until(mounted, () => mainNote(mounted) === 'absent', 'the conversation is gone');
  await until(mounted, () => rooms.at(-1) === null, 'the last word is null, so nothing stale is left for a remount');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});
