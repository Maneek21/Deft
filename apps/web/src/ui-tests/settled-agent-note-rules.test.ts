/**
 * When a "Sent to…" or "Queued for…" note settles (170, piece 31): the pure
 * rules of lib/settled-agent-note.ts. The mounted test beside this one shows
 * the note turning in the real conversation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  oneToOneDmAgent,
  settledAgentNotes,
  type NoteAction,
  type NoteMessage,
  type NoteRoomMember,
} from '../lib/settled-agent-note';

const VIEWER = 'u-priya';
const DEFTY = 'u-defty';
const AGENT = 'u-forge';
const EMPLOYEE = 'e-forge';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 9, minute)).toISOString();

const person = (id: string, name: string): NoteRoomMember => ({ id, name, kind: 'human' });
const agentMember = (id: string, name: string): NoteRoomMember => ({ id, name, kind: 'agent' });
const DM_MEMBERS: NoteRoomMember[] = [person(VIEWER, 'Priya'), agentMember(AGENT, 'Forge')];

const WORDINGS = {
  sent: 'Sent to Forge. They will reply here when they pick it up.',
  offline: 'Queued for Forge. Their runtime is offline; Deft will deliver this when it reconnects.',
  never: 'Queued for Forge. Connect their runtime to deliver it.',
} as const;

type Wording = keyof typeof WORDINGS;

const ask = (minute: number, extra: Partial<NoteMessage> = {}): NoteMessage & { content: string } => ({
  id: `ask-${minute}`, user_id: VIEWER, created_at: at(minute), parent_id: null, metadata: null, content: 'Please draft it', ...extra,
});
const note = (minute: number, wording: Wording = 'offline', extra: Partial<NoteMessage> = {}): NoteMessage & { content: string } => ({
  id: `note-${minute}`, user_id: DEFTY, created_at: at(minute), parent_id: null, content: WORDINGS[wording],
  metadata: { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: EMPLOYEE, delivery_state: wording === 'sent' ? 'sent' : 'queued' },
  ...extra,
});
const reply = (minute: number, extra: Partial<NoteMessage & { file_ids: string[] }> = {}): NoteMessage & { content: string; file_ids: string[] } => ({
  id: `reply-${minute}`, user_id: AGENT, created_at: at(minute), parent_id: null, metadata: { is_agent_reply: true }, content: 'Done.', file_ids: [], ...extra,
});

function settled(messages: readonly NoteMessage[], options: {
  spaceType?: string;
  members?: NoteRoomMember[];
  actions?: Record<string, NoteAction[]>;
} = {}): string[] {
  const agent = oneToOneDmAgent({ spaceType: options.spaceType ?? 'dm', members: options.members ?? DM_MEMBERS, viewerId: VIEWER, deftyUserId: DEFTY });
  const actions = options.actions ?? {};
  return [...settledAgentNotes({ messages, agent, deftyUserId: DEFTY, actionsFor: (id) => actions[id] }).keys()];
}

test('the one agent of a DM: the viewer and exactly one agent, Defty aside', () => {
  assert.deepEqual(oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: VIEWER, deftyUserId: DEFTY }), { userId: AGENT, name: 'Forge' });
  // Defty in the DM too, by its user id or by is_defty from the members list.
  assert.deepEqual(oneToOneDmAgent({ spaceType: 'dm', members: [...DM_MEMBERS, agentMember(DEFTY, 'Defty')], viewerId: VIEWER, deftyUserId: DEFTY })?.userId, AGENT);
  assert.deepEqual(oneToOneDmAgent({ spaceType: 'dm', members: [...DM_MEMBERS, { ...agentMember('u-d2', 'Defty'), is_defty: true }], viewerId: VIEWER, deftyUserId: null })?.userId, AGENT);
  // No agent to name: a person's DM, Defty's own DM, a DM the viewer is not in, members not read yet.
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: [person(VIEWER, 'Priya'), person('u-nadia', 'Nadia')], viewerId: VIEWER, deftyUserId: DEFTY }), null);
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: [person(VIEWER, 'Priya'), agentMember(DEFTY, 'Defty')], viewerId: VIEWER, deftyUserId: DEFTY }), null);
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: [person('u-nadia', 'Nadia'), agentMember(AGENT, 'Forge')], viewerId: VIEWER, deftyUserId: DEFTY }), null);
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: [], viewerId: VIEWER, deftyUserId: DEFTY }), null);
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: null, deftyUserId: DEFTY }), null);
});

for (const wording of Object.keys(WORDINGS) as Wording[]) {
  test(`"${WORDINGS[wording].slice(0, 20)}…" settles after a later reply from the one agent`, () => {
    const messages = [ask(0), note(1, wording), reply(30)];
    assert.deepEqual(settled(messages), ['note-1']);
    const agent = oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: VIEWER, deftyUserId: DEFTY });
    assert.equal(settledAgentNotes({ messages, agent, deftyUserId: DEFTY }).get('note-1'), 'Delivered to Forge.');
  });
}

test('not settled before any reply', () => {
  for (const wording of Object.keys(WORDINGS) as Wording[]) assert.equal(settled([ask(0), note(1, wording)]).length, 0, wording);
  assert.equal(settled([ask(0), note(1), ask(5, { id: 'ask-again' })]).length, 0, 'the viewer writing again is no answer');
});

test('not settled by a reply in another thread, or by a reply from before the note', () => {
  assert.equal(settled([ask(0), note(1), reply(30, { parent_id: 'thread-x' })]).length, 0, 'another thread');
  assert.equal(settled([reply(0), ask(1), note(2)]).length, 0, 'an earlier reply');
  // A note inside a thread settles only on that thread's reply.
  const inThread = [note(1, 'offline', { parent_id: 'thread-x' })];
  assert.equal(settled([...inThread, reply(30)]).length, 0, 'a top-level reply for a thread note');
  assert.deepEqual(settled([...inThread, reply(30, { parent_id: 'thread-x' })]), ['note-1']);
});

test('the same minute: list order decides', () => {
  assert.deepEqual(settled([note(1), reply(1)]), ['note-1']);
  assert.equal(settled([reply(1), note(1)]).length, 0);
});

test('a deleted reply does not settle it', () => {
  assert.equal(settled([ask(0), note(1), reply(30, { is_deleted: true })]).length, 0);
});

test('not settled in a channel, a private channel or a group DM', () => {
  const messages = [ask(0), note(1), reply(30)];
  for (const spaceType of ['public', 'private', 'group_dm']) {
    assert.equal(settled(messages, { spaceType }).length, 0, spaceType);
  }
});

test('not settled in a DM with two agents', () => {
  const members = [...DM_MEMBERS, agentMember('u-flint', 'Flint')];
  assert.equal(settled([ask(0), note(1), reply(30)], { members }).length, 0);
});

test("Defty's own messages never count", () => {
  const defty = { id: 'defty-30', user_id: DEFTY, created_at: at(30), parent_id: null, metadata: { is_agent_reply: true } };
  assert.equal(settled([ask(0), note(1), defty]).length, 0);
  // Another delivery note (Defty's) is no answer either.
  assert.equal(settled([ask(0), note(1), note(2)]).length, 0);
  // Even where Defty is the only other member, nothing settles.
  assert.equal(settled([ask(0), note(1), defty], { members: [person(VIEWER, 'Priya'), agentMember(DEFTY, 'Defty')] }).length, 0);
});

test('a later file from the agent settles it ("Sent to…", the simulation\'s case)', () => {
  const file = reply(40, { id: 'file-40', file_ids: ['f-1'] });
  assert.deepEqual(settled([ask(0), note(1, 'sent'), file]), ['note-1']);
});

test('a later approval request from the agent settles it; another agent\'s, an earlier one or queued work does not', () => {
  // The agent's request is shown under the message it was asked about: here the viewer's ask, before the note.
  const messages = [ask(0), note(1)];
  const request = (extra: Partial<NoteAction> = {}): NoteAction => ({ action: 'create_task', created_at: at(20), agent_employee_id: EMPLOYEE, ...extra });
  assert.deepEqual(settled(messages, { actions: { 'ask-0': [request()] } }), ['note-1']);
  assert.equal(settled(messages, { actions: { 'ask-0': [request({ agent_employee_id: 'e-other' })] } }).length, 0, "another agent's");
  assert.equal(settled(messages, { actions: { 'ask-0': [request({ agent_employee_id: null })] } }).length, 0, "Defty's (no agent)");
  assert.equal(settled(messages, { actions: { 'ask-0': [request({ created_at: at(0) })] } }).length, 0, 'from before the note');
  assert.equal(settled(messages, { actions: { 'ask-0': [request({ created_at: null })] } }).length, 0, 'no time');
  assert.equal(settled(messages, { actions: { 'ask-0': [request({ action: 'chat_mention' })] } }).length, 0, 'queued work');
  // Under a message of another thread.
  const elsewhere = [...messages, ask(10, { id: 'ask-thread', parent_id: 'thread-x' })];
  assert.equal(settled(elsewhere, { actions: { 'ask-thread': [request()] } }).length, 0, 'another thread');
  // Not in a channel.
  assert.equal(settled(messages, { spaceType: 'public', actions: { 'ask-0': [request()] } }).length, 0, 'a channel');
});

test('an untrusted look-alike is never touched', () => {
  // The same words and subtype, written by a person: no system_note kind.
  const lookAlike = { ...note(1), id: 'fake', user_id: VIEWER, metadata: { subtype: 'byoa_mention_received', agent_employee_id: EMPLOYEE } };
  assert.equal(settled([lookAlike, reply(30)]).length, 0);
  // Metadata that is not an object, or a note of another subtype.
  assert.equal(settled([{ ...note(1), metadata: 'system_note' }, reply(30)]).length, 0);
  assert.equal(settled([{ ...note(1), metadata: { kind: 'system_note', subtype: 'task_status_changed', agent_employee_id: EMPLOYEE } }, reply(30)]).length, 0);
  assert.equal(settled([{ ...note(1), metadata: { kind: 'system_note', subtype: 'byoa_mention_received' } }, reply(30)]).length, 0, 'no agent id');
  // An agent message carrying system_note metadata is not a reply either.
  assert.equal(settled([note(1), reply(30, { metadata: { kind: 'system_note' } })]).length, 0);
});

// ---- Round 2 ----

test('C: only a note Defty wrote counts: a full look-alike by the viewer or by the agent is never changed', () => {
  // The right kind, subtype and agent id, but not written by Defty.
  const byViewer = { ...note(1), id: 'forged-viewer', user_id: VIEWER };
  const byAgent = { ...note(2), id: 'forged-agent', user_id: AGENT };
  assert.deepEqual(settled([byViewer, reply(30)]), []);
  assert.deepEqual(settled([byAgent, reply(30)]), []);
  // The real note beside them still settles.
  assert.deepEqual(settled([byViewer, byAgent, note(3), reply(30)]), ['note-3']);
});

test('C: with no Defty id known, nothing settles', () => {
  const messages = [ask(0), note(1), reply(30)];
  // No id and no member marked is_defty: the DM agent cannot be told from Defty.
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: VIEWER, deftyUserId: null }), null);
  assert.equal(oneToOneDmAgent({ spaceType: 'dm', members: [person(VIEWER, 'Priya'), agentMember(DEFTY, 'Defty')], viewerId: VIEWER, deftyUserId: null }), null, "Defty's own DM");
  // Even given the agent, a note cannot be checked without Defty's id.
  const agent = { userId: AGENT, name: 'Forge' };
  assert.equal(settledAgentNotes({ messages, agent, deftyUserId: null }).size, 0);
  assert.equal(settledAgentNotes({ messages, agent, deftyUserId: undefined }).size, 0);
});

test('D: notes naming two agents settle none of them', () => {
  const other = (minute: number) => note(minute, 'offline', { id: `other-${minute}`, metadata: { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-other', delivery_state: 'queued' } });
  assert.deepEqual(settled([ask(0), note(1), other(2), reply(30)]), []);
  // A note for another agent elsewhere in the room (outside this list) counts too.
  const agent = oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: VIEWER, deftyUserId: DEFTY });
  assert.equal(settledAgentNotes({ messages: [ask(0), note(1), reply(30)], agent, deftyUserId: DEFTY, otherNoteEmployeeIds: ['e-other'] }).size, 0);
  // The same agent named elsewhere is no conflict.
  assert.deepEqual([...settledAgentNotes({ messages: [ask(0), note(1), reply(30)], agent, deftyUserId: DEFTY, otherNoteEmployeeIds: [EMPLOYEE] }).keys()], ['note-1']);
});

/** The rule as round 1 wrote it, note by note, kept here to check the indexed version against. */
function reference(messages: readonly NoteMessage[], actions: Record<string, NoteAction[]>): string[] {
  const queued = new Set(['chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report']);
  const time = (value: string | null | undefined) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);
  const after = (later: { at: number; index: number | null }, before: { at: number; index: number }) => {
    if (Number.isFinite(later.at) && Number.isFinite(before.at) && later.at !== before.at) return later.at > before.at;
    return later.index !== null && later.index > before.index;
  };
  const isNote = (m: NoteMessage) => {
    const meta = m.metadata as Record<string, unknown> | null | undefined;
    return m.user_id === DEFTY && meta?.kind === 'system_note' && meta.subtype === 'byoa_mention_received' && typeof meta.agent_employee_id === 'string';
  };
  const out: string[] = [];
  messages.forEach((n, i) => {
    if (n.is_deleted || !isNote(n)) return;
    const employee = (n.metadata as { agent_employee_id: string }).agent_employee_id;
    const where = { at: time(n.created_at), index: i };
    const thread = n.parent_id ?? null;
    const answered = messages.some((m, j) => {
      if (j === i || (m.parent_id ?? null) !== thread || isNote(m)) return false;
      const meta = m.metadata as Record<string, unknown> | null | undefined;
      if (m.user_id === AGENT && !m.is_deleted && meta?.kind !== 'system_note' && after({ at: time(m.created_at), index: j }, where)) return true;
      return (actions[m.id] ?? []).some((a) => a.agent_employee_id === employee && !queued.has(a.action ?? '') && after({ at: time(a.created_at), index: null }, where));
    });
    if (answered) out.push(n.id);
  });
  return out;
}

test('E: a long conversation with many notes, replies and approvals: the indexed result is the rule\'s', () => {
  // A fixed sequence (no randomness): times that repeat, times unknown, three threads, deleted rows, approvals.
  let seed = 7;
  const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const threads = [null, 'thread-a', 'thread-b'];
  const messages: NoteMessage[] = [];
  const actions: Record<string, NoteAction[]> = {};
  for (let i = 0; i < 600; i += 1) {
    const thread = threads[next(3)] ?? null;
    const roll = next(10);
    const minute = Math.floor(i / 3);
    const created_at = next(25) === 0 ? 'not a time' : at(minute);
    if (roll < 3) {
      messages.push({ id: `n${i}`, user_id: DEFTY, created_at, parent_id: thread, is_deleted: next(15) === 0,
        metadata: { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: EMPLOYEE } });
    } else if (roll < 5) {
      messages.push({ id: `r${i}`, user_id: AGENT, created_at, parent_id: thread, is_deleted: next(12) === 0, metadata: { is_agent_reply: true } });
    } else {
      messages.push({ id: `a${i}`, user_id: VIEWER, created_at, parent_id: thread, metadata: null });
      if (next(6) === 0) {
        actions[`a${i}`] = [{ action: next(4) === 0 ? 'chat_mention' : 'create_task', created_at: at(minute + next(3) - 1), agent_employee_id: next(5) === 0 ? 'e-other' : EMPLOYEE }];
      }
    }
  }
  const got = settled(messages, { actions });
  const want = reference(messages, actions);
  assert.ok(want.length > 20 && want.length < messages.length, `a mix of settled and waiting notes (${want.length})`);
  assert.deepEqual(got, want);
  // Indexed once per run: the approvals under each message are read once, not once for every note.
  let lookups = 0;
  const agent = oneToOneDmAgent({ spaceType: 'dm', members: DM_MEMBERS, viewerId: VIEWER, deftyUserId: DEFTY });
  settledAgentNotes({ messages, agent, deftyUserId: DEFTY, actionsFor: (id) => { lookups += 1; return actions[id]; } });
  assert.ok(lookups <= messages.length, `${lookups} approval lookups for ${messages.length} messages`);
});
