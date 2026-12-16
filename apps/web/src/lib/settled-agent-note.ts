import { isTrustedSystemMessage } from './message-presentation';

/**
 * A "Sent to <agent>" or "Queued for <agent>" note settles once the agent has
 * answered (170, piece 31).
 *
 * When a person writes to a connected agent, the server posts a note in the
 * conversation (`metadata.kind = 'system_note'`, `subtype =
 * 'byoa_mention_received'`) and never updates it. Hours after the agent
 * replied, the note still said the agent was offline. The screen now shows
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
 * conversation, so its notes stay as the server wrote them.
 */
export function oneToOneDmAgent(input: {
  spaceType: string | null | undefined;
  members: readonly NoteRoomMember[];
  viewerId: string | null | undefined;
  deftyUserId: string | null | undefined;
}): NoteAgent | null {
  const { spaceType, members, viewerId, deftyUserId } = input;
  if (spaceType !== 'dm' || !viewerId) return null;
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

/** The server-authored agent id of a delivery note, or null when the row is not one. */
export function agentNoteEmployeeId(message: { metadata?: unknown }): string | null {
  const metadata = metadataOf(message);
  if (!metadata || metadata.subtype !== AGENT_NOTE_SUBTYPE) return null;
  return typeof metadata.agent_employee_id === 'string' && metadata.agent_employee_id ? metadata.agent_employee_id : null;
}

const threadOf = (message: { parent_id?: string | null }) => message.parent_id ?? null;

function timeOf(value: string | null | undefined): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * Whether `later` comes after `note`: by created_at, and where the two times
 * are equal or unknown, by their places in the list.
 */
function comesAfter(later: { at: number; index: number | null }, note: { at: number; index: number }): boolean {
  if (Number.isFinite(later.at) && Number.isFinite(note.at) && later.at !== note.at) return later.at > note.at;
  return later.index !== null && later.index > note.index;
}

/**
 * The delivery notes of a conversation that are settled, each with the words
 * to show in place of the server's. Every wording the server writes ("Sent
 * to…", "Queued for… offline", "Queued for… Connect") settles the same way.
 *
 * A note settles once, in its own thread and after it, there is a message
 * (a file is a message with an attachment) from the DM's agent, or an approval
 * request the agent the note names made itself, under a message of that
 * thread. Defty's messages and other notes never count.
 */
export function settledAgentNotes(input: {
  messages: readonly NoteMessage[];
  agent: NoteAgent | null;
  actionsFor?: (messageId: string) => readonly NoteAction[] | undefined;
}): Map<string, string> {
  const { messages, agent, actionsFor } = input;
  const settled = new Map<string, string>();
  if (!agent) return settled;

  messages.forEach((note, noteIndex) => {
    if (note.is_deleted) return;
    const employeeId = agentNoteEmployeeId(note);
    if (!employeeId) return;
    const where = { at: timeOf(note.created_at), index: noteIndex };
    const thread = threadOf(note);

    const answered = messages.some((message, index) => {
      if (index === noteIndex || threadOf(message) !== thread) return false;
      // The agent's own message or file.
      if (message.user_id === agent.userId && !message.is_deleted && !metadataOf(message)
        && comesAfter({ at: timeOf(message.created_at), index }, where)) return true;
      // An approval request the agent made, under a message of this thread.
      if (!actionsFor) return false;
      return (actionsFor(message.id) ?? []).some((action) => action.agent_employee_id === employeeId
        && !QUEUED_WORK_ACTIONS.has(action.action ?? '')
        && comesAfter({ at: timeOf(action.created_at), index: null }, where));
    });
    if (answered) settled.set(note.id, `Delivered to ${agent.name}.`);
  });
  return settled;
}
