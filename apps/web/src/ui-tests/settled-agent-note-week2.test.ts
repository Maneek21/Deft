/**
 * Round 3, item C (170, piece 31): the shape the month simulation met in its
 * second week. A one-to-one DM between Nadia and the agent Prism, named as a
 * person would name it, holding three request pairs: at 9:35 and at 4:15 the
 * note says "Queued for Prism…", at 11:11 it says "Sent to Prism…". In each
 * pair Prism asks to send a file, Nadia approves, and Prism's file message
 * follows. Every note settles to "Delivered to Prism.", and each only on its
 * own pair's later answer, never on an earlier pair's.
 * The real SpaceChat, with the room's approvals as the server lists them.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { bundle, file, human, agent, mount, pause, until, type Mounted } from './settled-note-mount';

const QUEUED = 'Queued for Prism. Their runtime is offline; Deft will deliver this when it reconnects.';
const SENT = 'Sent to Prism. They will reply here when they pick it up.';
const DELIVERED = 'Delivered to Prism.';
const MEMBERS = [human('u-priya', 'Nadia Rahman'), agent('u-prism', 'Prism')];

const time = (hour: number, minute: number, second = 0) => new Date(Date.UTC(2026, 11, 9, hour, minute, second)).toISOString();
function message(id: string, userId: string, name: string, kind: string, createdAt: string, content: string, metadata: object | null = null) {
  return {
    id, space_id: 'beacon', user_id: userId, user_name: name, user_avatar: null, user_kind: kind, content, is_deleted: false, is_pinned: false,
    edited_at: null, created_at: createdAt, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: null, metadata,
  };
}

type Pair = { key: string; hour: number; minute: number; state: 'queued' | 'sent' };
const PAIRS: Pair[] = [
  { key: 'p1', hour: 9, minute: 35, state: 'queued' },
  { key: 'p2', hour: 11, minute: 11, state: 'sent' },
  { key: 'p3', hour: 16, minute: 15, state: 'queued' },
];
const words = (pair: Pair) => (pair.state === 'queued' ? QUEUED : SENT);

/** A pair: Nadia's request, Defty's note under it, then (when answered) Prism's file message two minutes later. */
const request = (pair: Pair) => message(`${pair.key}-ask`, 'u-priya', 'Nadia Rahman', 'human', time(pair.hour, pair.minute),
  `@Prism can you send me this week's Beacon summary as a file?`);
const note = (pair: Pair) => message(`${pair.key}-note`, 'u-defty', 'Defty', 'agent', time(pair.hour, pair.minute, 1), words(pair),
  { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-prism', delivery_state: pair.state });
const fileMessage = (pair: Pair) => ({
  ...message(`${pair.key}-file`, 'u-prism', 'Prism', 'agent', time(pair.hour, pair.minute + 2), 'Beacon-week-2.md',
    { is_agent_reply: true, subtype: 'agent_document', agent_action_id: `${pair.key}-send`, source_message_id: `${pair.key}-ask` }),
  file_ids: [`${pair.key}-f`],
  files: [{ id: `${pair.key}-f`, name: 'Beacon-week-2.md', type: 'text/markdown', size: 1200, url: `/api/files/${pair.key}-f` }],
});
/** Prism's approved request to send the file, under Nadia's request, a minute after it. */
const approvedSend = (pair: Pair) => ({
  id: `${pair.key}-send`, action: 'document_send', status: 'approved', approval_status: 'approved', agent_employee_id: 'e-prism',
  message_id: `${pair.key}-ask`, space_id: 'beacon', created_at: time(pair.hour, pair.minute + 1), decided_at: time(pair.hour, pair.minute + 1, 30),
  params: { filename: 'Beacon-week-2.md' }, review_level: 'card', connected_tool: false, content_withheld: false, proposer: 'Prism', target: null,
});

/** Pairs 1..answered fully answered; the next pair (if any) asked, with its note, and no answer yet. */
function stage(answered: number) {
  const history: object[] = [];
  const receipts: object[] = [];
  PAIRS.forEach((pair, index) => {
    if (index > answered) return;
    history.push(request(pair), note(pair));
    if (index < answered) { history.push(fileMessage(pair)); receipts.unshift(approvedSend(pair)); }
  });
  return { history, receipts };
}

const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
const name = globalThis.__settled.spaceName;
const spaces = [{ id: 'beacon', name, type: 'dm', description: null, topic: null, is_default: false }];
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: chatContext(spaces) }, createElement(SpaceChat, { spaceId: 'beacon', spaceName: name, spaceType: 'dm' }))));
`;

let code = '';
before(async () => { code = await bundle(ENTRY); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

function open(history: object[], receipts: object[], spaceName = 'Beacon • Nadia and Prism') {
  const mounted = mount(code, 'http://127.0.0.1/chat?space=beacon', { spaceName }, (_method, bare) => {
    if (bare === '/api/messages/beacon') return { body: { messages: history, next_cursor: null } };
    if (bare === '/api/spaces/beacon/members') return { body: MEMBERS };
    if (bare === '/api/agent/actions/settled-by-space') return { body: receipts };
    return undefined;
  });
  opened.push(mounted);
  return mounted;
}

/** Each pair's note as shown: 'settled' with the settled words, its own words, or absent. */
function notes(mounted: Mounted) {
  return PAIRS.map((pair) => {
    const pill = mounted.document.querySelector(`[data-message-id="${pair.key}-note"] span.inline-block`);
    if (!pill) return 'absent';
    if (pill.getAttribute('data-agent-note') === 'settled') return pill.textContent.trim() === DELIVERED ? 'settled' : 'settled-wrong-words';
    return pill.textContent.trim() === words(pair) ? pair.state : 'other';
  });
}
const loaded = (mounted: Mounted, count: number) => () => notes(mounted).filter((state) => state !== 'absent').length === count
  && (mounted.window.__deftApiCalls ?? []).some((call: { path: string }) => call.path === '/api/spaces/beacon/members');

test('week 2: each note waits for its own pair\'s answer, and an earlier pair\'s file or approval never settles a later note', async () => {
  const expected = [
    ['queued', 'absent', 'absent'],
    ['settled', 'sent', 'absent'],
    ['settled', 'settled', 'queued'],
  ];
  for (let answered = 0; answered < PAIRS.length; answered += 1) {
    const { history, receipts } = stage(answered);
    const mounted = open(history, receipts);
    await until(mounted, loaded(mounted, answered + 1), `stage ${answered}: the notes and the members`);
    // Members and approvals are read; the settled state is final.
    await until(mounted, () => notes(mounted).join() === expected[answered]!.join(), `stage ${answered}: ${notes(mounted).join()} (want ${expected[answered]!.join()})`);
    await pause(300);
    assert.deepEqual(notes(mounted), expected[answered]);
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  }
});

test('week 2: all three pairs answered: every note reads "Delivered to Prism.", whatever the DM is named', async () => {
  const { history, receipts } = stage(PAIRS.length);
  for (const name of ['Beacon • Nadia and Prism', 'Prism']) {
    const mounted = open(history, receipts, name);
    await until(mounted, () => notes(mounted).every((state) => state === 'settled'), `${name}: ${notes(mounted).join()}`);
    assert.ok(!mounted.document.body.textContent.includes(QUEUED) && !mounted.document.body.textContent.includes(SENT), 'no note keeps its server words');
    assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
  }
});

test('week 2: the 4:15 PM pair live: the note stays queued until Prism\'s file arrives, then settles', async () => {
  const { history, receipts } = stage(2);
  const mounted = open(history, receipts);
  await until(mounted, () => notes(mounted).join() === 'settled,settled,queued', `before the file: ${notes(mounted).join()}`);
  mounted.window.__deftDeliver('message:new', fileMessage(PAIRS[2]!));
  await until(mounted, () => notes(mounted)[2] === 'settled', 'the 4:15 PM note settles on Prism\'s file');
  assert.deepEqual(notes(mounted), ['settled', 'settled', 'settled']);
  assert.equal(mounted.problems.length, 0, mounted.problems.join('\n'));
});
