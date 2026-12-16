/**
 * Round 2, item B (170, piece 31): a delivery note is settled only by the
 * newest member list of the current visit. A list from an earlier visit, an
 * older read that answers late, or a failed read never makes it settle.
 * The real SpaceChat, switched between two DMs as the chat page switches it.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { ONE_AGENT, QUEUED, SETTLED, TWO_AGENTS, NOTE_META, bundle, calls, file, mount, pause, row, until, type Mounted } from './settled-note-mount';

const HISTORY = [
  row('d1', 'ask', 'u-priya', 'Priya Shah', 'human', 0, 'Forge, please draft the launch note.'),
  row('d1', 'note', 'u-defty', 'Defty', 'agent', 1, QUEUED, NOTE_META),
  row('d1', 'reply', 'u-forge', 'Forge', 'agent', 45, 'Here is the draft.', { is_agent_reply: true }),
];

const ENTRY = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
const spaces = ['d1', 'd2'].map((id) => ({ id, name: id, type: 'dm', description: null, topic: null, is_default: false }));
function Room() {
  // The chat page keeps one SpaceChat and changes its space.
  const [spaceId, setSpaceId] = useState('d1');
  globalThis.__settled.go = setSpaceId;
  return createElement(SpaceChat, { spaceId, spaceName: spaceId, spaceType: 'dm' });
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: chatContext(spaces) }, createElement(Room))));
`;

let code = '';
before(async () => { code = await bundle(ENTRY); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

/** d1's members as the server has them now; each read may be held ('hold') or fail ('fail'), in turn. */
function open() {
  const server: { members: Record<string, object[]>; next: Record<string, string[]>; held: Array<() => void> } = {
    members: { d1: ONE_AGENT, d2: ONE_AGENT }, next: { d1: [], d2: [] }, held: [],
  };
  const mounted = mount(code, 'http://127.0.0.1/chat?space=d1', {}, (_method, bare) => {
    if (bare === '/api/messages/d1') return { body: { messages: HISTORY, next_cursor: null } };
    if (bare === '/api/messages/d2') return { body: { messages: [], next_cursor: null } };
    const members = bare.match(/^\/api\/spaces\/(d[12])\/members$/);
    if (members) {
      const id = members[1]!;
      // The answer is the list at the time of the request.
      const body = JSON.parse(JSON.stringify(server.members[id]));
      const mode = server.next[id]!.shift();
      if (mode === 'fail') return { status: 500, body: { error: 'Failed to fetch space members', code: 'INTERNAL_ERROR' } };
      if (mode === 'hold') return new Promise((resolve) => { server.held.push(() => resolve({ body })); });
      return { body };
    }
    if (bare === '/api/members') return { body: TWO_AGENTS };
    return undefined;
  });
  opened.push(mounted);
  return { ...mounted, server };
}

const noteState = (mounted: Mounted) => {
  const pill = mounted.document.querySelector('[data-message-id="note"] span.inline-block');
  if (!pill) return 'absent';
  return pill.getAttribute('data-agent-note') === 'settled' ? 'settled' : pill.textContent.trim() === QUEUED ? 'queued' : 'other';
};
const settledAtFirst = async (mounted: Mounted) => {
  await until(mounted, () => noteState(mounted) === 'settled', 'the note settles on the first visit');
  assert.equal(mounted.document.querySelector('[data-message-id="note"] span.inline-block').textContent.trim(), SETTLED);
};

for (const answer of ['hold', 'fail'] as const) {
  test(`A → B → A: on the way back, A's earlier list is not used while its new read is ${answer === 'hold' ? 'delayed' : 'failing'}`, async () => {
    const mounted = open();
    await settledAtFirst(mounted);
    // B's read never answers (the visit moves on before it does).
    mounted.server.next.d2!.push('hold');
    mounted.window.__settled.go('d2');
    await until(mounted, () => calls(mounted, '/api/spaces/d2/members') === 1, "B's members read");
    // Meanwhile a second agent joins A, and A's next read is held or fails.
    mounted.server.members.d1 = TWO_AGENTS;
    mounted.server.next.d1!.push(answer);
    mounted.window.__settled.go('d1');
    await until(mounted, () => calls(mounted, '/api/spaces/d1/members') === 2 && noteState(mounted) !== 'absent', "A's history and members read again");
    await pause(300);
    assert.equal(noteState(mounted), 'queued', 'until a fresh list arrives, the note stays as written');
    if (answer === 'hold') {
      mounted.server.held.at(-1)!();
      await pause(300);
      assert.equal(noteState(mounted), 'queued', 'a DM with two agents settles nothing');
    }
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  });
}

test('an older one-agent answer that arrives after a newer two-agent answer settles nothing', async () => {
  const mounted = open();
  await settledAtFirst(mounted);
  // A re-read starts while the DM still has one agent, and is held.
  mounted.server.next.d1!.push('hold');
  mounted.window.__deftDeliver('space:member_joined', { space_id: 'd1', user_id: 'u-forge' });
  await until(mounted, () => mounted.server.held.length === 1, 'the first re-read is held');
  // Flint joins: the next re-read answers at once with two agents.
  mounted.server.members.d1 = TWO_AGENTS;
  mounted.window.__deftDeliver('space:member_joined', { space_id: 'd1', user_id: 'u-flint' });
  await until(mounted, () => noteState(mounted) === 'queued', 'two agents: the note goes back to its words');
  // The older answer (one agent) arrives last.
  mounted.server.held[0]!();
  await pause(300);
  assert.equal(noteState(mounted), 'queued', 'the older list is not taken');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});
