import { isTrustedSystemMessage } from './message-presentation';

/**
 * A "Sent to <agent>" or "Queued for <agent>" note settles once the agent has
 * answered (170, piece 31).
 *
 * When a person writes to a connected agent, the server posts a note in the
 * conversation (`metadata.kind = 'system_note'`, `subtype =
 * 'byoa_mention_received'`). Until 171 it never updated it (it now does, and
 * takes it away once the agent has answered): hours after the agent replied,
 * the note still said the agent was offline. For those the screen shows
 * such a note as delivered once the agent's own later message, file or
 * approval request is in the same conversation and thread: that proves the
 * agent picked the work up.
 *
 * Only in a one-to-one DM with a single agent. Chat messages carry no agent
 * id and the members list carries no `agent_employee_id`, so the agent a note
 * names can be tied to a user only where the DM holds the viewer and exactly
 * one agent (Defty aside). Channels, group DMs and any other DM keep the
 * server's wording.
 */

export const AGENT_NOTE_SUBTYPE = 'byoa_mention_received';

/** Work queued for an agent: the server's own routing rows, never the agent's activity. */
const QUEUED_WORK_ACTIONS = new Set(['chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report']);

export type NoteMessage = {
  id: string;
  user_id: string;
  created_at: string;
  is_deleted?: boolean | null;
  parent_id?: string | null;
  metadata?: unknown;
};

export type NoteRoomMember = {
  id: string;
  kind?: string | null;
  name?: string | null;
  is_defty?: boolean | null;
};

/** An agent action as a conversation lists it under a message (pending or finished). */
export type NoteAction = {
  action?: string | null;
  created_at?: string | null;
  agent_employee_id?: unknown;
};


export type NoteAgent = { userId: string; name: string };

/**
 * The one agent of a one-to-one agent DM: a `dm` the viewer is in, whose other
 * members are exactly one agent-kind user besides Defty. Null for any other
 * conversation, so its notes stay as the server wrote them. Null too when
 * Defty cannot be told apart (no Defty id and no member marked `is_defty`):
 * Defty is an agent-kind user, so its own DM would otherwise look like one.
 */
export function oneToOneDmAgent(input: {
  spaceType: string | null | undefined;
  members: readonly NoteRoomMember[];
  viewerId: string | null | undefined;
  deftyUserId: string | null | undefined;
}): NoteAgent | null {
  const { spaceType, members, viewerId, deftyUserId } = input;
  if (spaceType !== 'dm' || !viewerId) return null;
  if (!deftyUserId && !members.some((member) => member.is_defty === true)) return null;
  if (!members.some((member) => member.id === viewerId)) return null;
  const isDefty = (member: NoteRoomMember) => member.is_defty === true || (Boolean(deftyUserId) && member.id === deftyUserId);
  const others = members.filter((member) => member.id !== viewerId && !isDefty(member));
  if (others.length !== 1) return null;
  const [agent] = others;
  if (!agent || agent.kind !== 'agent') return null;
  return { userId: agent.id, name: agent.name?.trim() || 'the agent' };
}

function metadataOf(message: { metadata?: unknown }): Record<string, unknown> | null {
  return isTrustedSystemMessage(message.metadata) ? message.metadata as Record<string, unknown> : null;
}

/**
 * The agent id a delivery note names, or null when the row is not one: it must
 * carry server-authored metadata (`isTrustedSystemMessage`) of the subtype, an
 * agent id, and be written by Defty, as the server writes every such note.
 * Without Defty's id nothing is a note.
 */
export function agentNoteEmployeeId(message: { user_id?: string; metadata?: unknown }, deftyUserId: string | null | undefined): string | null {
  if (!deftyUserId || message.user_id !== deftyUserId) return null;
  const metadata = metadataOf(message);
  if (!metadata || metadata.subtype !== AGENT_NOTE_SUBTYPE) return null;
  // Only the notes nobody updates: a newer one says itself what is true now.
  if (metadata.delivery_state !== undefined && metadata.delivery_state !== 'sent' && metadata.delivery_state !== 'queued') return null;
  return typeof metadata.agent_employee_id === 'string' && metadata.agent_employee_id ? metadata.agent_employee_id : null;
}

/** The distinct agent ids the delivery notes of a list name. */
export function noteEmployeeIds(messages: readonly NoteMessage[], deftyUserId: string | null | undefined): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    const id = message.is_deleted ? null : agentNoteEmployeeId(message, deftyUserId);
    if (id) ids.add(id);
  }
  return [...ids];
}

const threadOf = (message: { parent_id?: string | null }) => message.parent_id ?? null;

function timeOf(value: string | null | undefined): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * The agent's replies in one thread, kept so that "is there one after this
 * note?" is a lookup. A reply comes after a note by created_at; where the two
 * times are equal or either is unknown, by their places in the list.
 */
type ThreadReplies = {
  /** The latest known time of any reply. */
  latestTime: number;
  /** The last place in the list of any reply. */
  latestIndex: number;
  /** The last place of a reply whose time is unknown. */
  latestUntimedIndex: number;
  /** The last place of a reply at each known time, for a note at the same time. */
  indexAtTime: Map<number, number>;
};

function hasReplyAfter(replies: ThreadReplies | undefined, at: number, index: number): boolean {
  if (!replies) return false;
  if (!Number.isFinite(at)) return replies.latestIndex > index;
  return replies.latestTime > at
    || replies.latestUntimedIndex > index
    || (replies.indexAtTime.get(at) ?? -1) > index;
}

/**
 * The delivery notes of a conversation that are settled, each with the words
 * to show in place of the server's. Every wording the server writes ("Sent
 * to…", "Queued for… offline", "Queued for… Connect") settles the same way.
 *
 * A note settles once, in its own thread and after it, there is a message
 * (a file is a message with an attachment) from the DM's agent, or an approval
 * request the agent the note names made itself, under a message of that
 * thread. An approval counts only by a known time after the note's. Defty's
 * messages and other notes never count.
 *
 * Nothing settles when the notes name more than one agent, here or in
 * `otherNoteEmployeeIds` (the rest of the room): the room's one agent cannot
 * then be the agent every note names.
 *
 * One pass over the list builds the replies and approval times by thread;
 * each note is then a lookup.
 */
export function settledAgentNotes(input: {
  messages: readonly NoteMessage[];
  agent: NoteAgent | null;
  deftyUserId: string | null | undefined;
  actionsFor?: (messageId: string) => readonly NoteAction[] | undefined;
  otherNoteEmployeeIds?: readonly string[];
}): Map<string, string> {
  const { messages, agent, deftyUserId, actionsFor, otherNoteEmployeeIds = [] } = input;
  const settled = new Map<string, string>();
  if (!agent || !deftyUserId) return settled;

  const notes: Array<{ id: string; employeeId: string; thread: string | null; at: number; index: number }> = [];
  const named = new Set(otherNoteEmployeeIds);
  const replies = new Map<string | null, ThreadReplies>();
  // The latest known time of an approval, by thread and by the agent id that made it.
  const approvals = new Map<string | null, Map<string, number>>();

  messages.forEach((message, index) => {
    const thread = threadOf(message);
    const employeeId = agentNoteEmployeeId(message, deftyUserId);
    if (employeeId) {
      if (message.is_deleted) return;
      named.add(employeeId);
      notes.push({ id: message.id, employeeId, thread, at: timeOf(message.created_at), index });
      return;
    }
    // The agent's own message or file.
    if (message.user_id === agent.userId && !message.is_deleted && !metadataOf(message)) {
      const at = timeOf(message.created_at);
      const entry = replies.get(thread) ?? { latestTime: Number.NEGATIVE_INFINITY, latestIndex: -1, latestUntimedIndex: -1, indexAtTime: new Map<number, number>() };
      entry.latestIndex = Math.max(entry.latestIndex, index);
      if (Number.isFinite(at)) {
        entry.latestTime = Math.max(entry.latestTime, at);
        entry.indexAtTime.set(at, Math.max(entry.indexAtTime.get(at) ?? -1, index));
      } else {
        entry.latestUntimedIndex = Math.max(entry.latestUntimedIndex, index);
      }
      replies.set(thread, entry);
    }
    // An approval request an agent made, under a message of this thread.
    for (const action of actionsFor?.(message.id) ?? []) {
      const by = action.agent_employee_id;
      const at = timeOf(action.created_at);
      if (typeof by !== 'string' || !by || QUEUED_WORK_ACTIONS.has(action.action ?? '') || !Number.isFinite(at)) continue;
      const byAgent = approvals.get(thread) ?? new Map<string, number>();
      byAgent.set(by, Math.max(byAgent.get(by) ?? Number.NEGATIVE_INFINITY, at));
      approvals.set(thread, byAgent);
    }
  });

  if (named.size > 1) return settled;
  for (const note of notes) {
    const approvedAt = approvals.get(note.thread)?.get(note.employeeId);
    const answered = hasReplyAfter(replies.get(note.thread), note.at, note.index)
      || (approvedAt !== undefined && Number.isFinite(note.at) && approvedAt > note.at);
    if (answered) settled.set(note.id, `Delivered to ${agent.name}.`);
  }
  return settled;
}

/**
 * What a conversation shares with its thread panel: its verified one-to-one
 * agent (or null) and the agent ids its loaded notes name, for the space it
 * was worked out for.
 */
export type NoteRoom = { spaceId: string; agent: NoteAgent | null; noteEmployeeIds: readonly string[] };

/**
 * What an open thread panel shares back with its conversation: the agent ids
 * its loaded notes name, so notes naming two agents across the conversation
 * and the thread settle none, in either list.
 */
export type ThreadNoteIds = { spaceId: string; threadId: string; noteEmployeeIds: readonly string[] };
