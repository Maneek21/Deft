/**
 * Round 2, item A (170, piece 31): a request asked inside a thread of a
 * one-to-one agent DM gets its delivery note inside that thread, and the
 * thread panel settles it as the conversation does. The real chat page, with
 * SpaceChat and ThreadPanel, opened on the thread from the address.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { ONE_AGENT, QUEUED, SETTLED, NOTE_META, bundle, file, mount, pause, row, until, type Mounted } from './settled-note-mount';

const ROOT = { ...row('d1', 'root', 'u-priya', 'Priya Shah', 'human', 0, 'Launch plan for Friday.'), reply_count: 2 };
const ASK = row('d1', 'ask', 'u-priya', 'Priya Shah', 'human', 5, 'Forge, can you check the dates in this plan?', null, 'root');
const NOTE = row('d1', 'note', 'u-defty', 'Defty', 'agent', 6, QUEUED, NOTE_META, 'root');
const REPLY = row('d1', 'reply', 'u-forge', 'Forge', 'agent', 40, 'Checked: Friday works, the review moves to Thursday.', { is_agent_reply: true }, 'root');

const ENTRY = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
const spaces = [{ id: 'd1', name: 'Forge', type: globalThis.__settled.spaceType, description: null, topic: null, is_default: false }];
function Harness() {
  // The layout's chat state: the page opens the thread named in the address.
  const [threadMessage, setThreadMessage] = useState(null);
  const [activeSpaceId, setActiveSpaceId] = useState('d1');
  const value = useMemo(() => chatContext(spaces, { activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, threadMessage, setThreadMessage }),
    [activeSpaceId, threadMessage]);
  return createElement(ChatContext.Provider, { value }, createElement(ChatPage));
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() }, createElement(Harness)));
`;

let code = '';
before(async () => { code = await bundle(ENTRY); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

async function openThread(replies: object[], spaceType = 'dm') {
  const mounted = mount(code, 'http://127.0.0.1/chat?space=d1&thread=root', { spaceType }, (_method, bare) => {
    if (bare === '/api/messages/d1') return { body: { messages: [ROOT], next_cursor: null } };
    if (bare === '/api/messages/root/thread') return { body: { parent: ROOT, replies } };
    if (bare === '/api/spaces/d1/members' || bare === '/api/members') return { body: ONE_AGENT };
    if (bare === '/api/spaces/d1') return { body: { id: 'd1', name: 'Forge', type: spaceType } };
    return undefined;
  });
  opened.push(mounted);
  // The thread's note is shown, and the room's members have been read.
  await until(mounted, () => mounted.document.body.textContent.includes(QUEUED) || mounted.document.querySelector('[data-agent-note="settled"]') !== null, 'the thread and its note');
  await until(mounted, () => (mounted.window.__deftApiCalls ?? []).some((call: { path: string }) => call.path === '/api/spaces/d1/members'), 'the members read');
  await pause(200);
  return mounted;
}

const settledNote = (mounted: Mounted) => mounted.document.querySelector('[data-agent-note="settled"]');

test('a reply in the same thread, arriving over the socket, settles the note in the thread panel', async () => {
  const mounted = await openThread([ASK, NOTE]);
  assert.ok(mounted.document.body.textContent.includes(QUEUED), 'before any reply, the server\'s words');
  assert.equal(settledNote(mounted), null);

  // A reply in another thread changes nothing.
  mounted.window.__deftDeliver('message:new', { ...REPLY, id: 'elsewhere', parent_id: 'other-root' });
  await pause(300);
  assert.ok(mounted.document.body.textContent.includes(QUEUED), 'a reply in another thread does not settle it');
  assert.equal(settledNote(mounted), null);

  mounted.window.__deftDeliver('message:new', REPLY);
  await until(mounted, () => settledNote(mounted) !== null, 'the note settles');
  assert.equal(settledNote(mounted).textContent.trim(), SETTLED);
  assert.ok(!mounted.document.body.textContent.includes(QUEUED), 'the queued words are gone');
  assert.match(settledNote(mounted).getAttribute('style') ?? '', /color: ?var\(--outline\)/);
  assert.ok(mounted.document.body.textContent.includes(REPLY.content), 'the reply shows below');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('reopening the thread after the reply shows the note settled', async () => {
  const mounted = await openThread([ASK, NOTE, REPLY]);
  await until(mounted, () => settledNote(mounted) !== null, 'settled on opening');
  assert.equal(settledNote(mounted).textContent.trim(), SETTLED);
  assert.ok(!mounted.document.body.textContent.includes(QUEUED));
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('a group DM thread keeps the note as written', async () => {
  const mounted = await openThread([ASK, NOTE, REPLY], 'group_dm');
  await pause(300);
  assert.equal(settledNote(mounted), null);
  assert.ok(mounted.document.body.textContent.includes(QUEUED));
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

/** The line the server keeps up to date (171): it says itself what is true, and leaves nothing behind. */
const LINE = row('d1', 'agent-line:1', 'u-defty', 'Defty', 'agent', 6, 'Sent to Forge. The answer comes in this thread.', { ...NOTE_META, delivery_state: 'waiting' }, 'root');

test('a line the server keeps changes in place in the thread, and goes with the answer', async () => {
  const mounted = await openThread([ASK, { ...NOTE, id: 'old' }]);
  const text = () => mounted.document.body.textContent as string;
  mounted.window.__deftDeliver('message:new', LINE);
  await until(mounted, () => text().includes(LINE.content), 'the line');
  const place = mounted.document.querySelector('[data-thread-reply="agent-line:1"]');
  assert.ok(place.textContent.includes('Defty'), 'with a name');

  mounted.window.__deftDeliver('message:edited', { ...LINE, content: 'Forge is working on it.', metadata: { ...LINE.metadata, delivery_state: 'working' } });
  await until(mounted, () => text().includes('Forge is working on it.'), 'the new words');
  assert.ok(!text().includes(LINE.content));
  assert.equal(mounted.document.querySelector('[data-thread-reply="agent-line:1"]'), place, 'the same row');

  mounted.window.__deftDeliver('message:new', REPLY);
  mounted.window.__deftDeliver('message:deleted', { id: 'agent-line:1', space_id: 'd1' });
  await until(mounted, () => mounted.document.querySelector('[data-thread-reply="agent-line:1"]') === null, 'the line goes');
  assert.ok(!text().includes('Forge is working on it.'));
  assert.ok(!/deleted/i.test(text()), 'and leaves no word about a deleted message');
  assert.match(text(), /3 replies/, 'the count is what is shown: the question, the old note and the answer');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('a step of an agent that nobody sees is not counted as a reply', async () => {
  const step = row('d1', 'step-1', 'u-me', 'Priya', 'human', 7, '', { kind: 'tool_result', hidden: true }, 'root');
  const mounted = await openThread([ASK, NOTE, step, REPLY]);
  assert.match(mounted.document.body.textContent, /3 replies/, 'the question, the note and the answer');
  assert.equal(mounted.document.querySelectorAll('[data-thread-reply="step-1"]').length, 0, 'and it is not drawn');
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});

test('reopened later, the thread shows no trace of a line that has gone', async () => {
  const mounted = await openThread([ASK, NOTE, { ...LINE, is_deleted: true, content: '', metadata: { kind: 'system_note' } }, REPLY]);
  assert.equal(mounted.document.querySelector('[data-thread-reply="agent-line:1"]'), null);
  assert.ok(!/deleted/i.test(mounted.document.body.textContent));
});
