import { and, eq, inArray, sql } from 'drizzle-orm';
import { messages, orgMembers, spaceMembers, spaces, userGroupMembers, userGroups, users } from '@deft/db/schema';
import { captureRealtimeAccessGeneration, emitToUser, getIO, getUserStatus, isRealtimeAccessGenerationCurrent } from '../socket.js';
import { conversationText, plainHandles } from './conversation-text.js';
import { db } from './db.js';
import { BROADCAST_HANDLES, parseMentions } from './mentions.js';
import { isHiddenMessage } from './thread-turns.js';

/**
 * Tells every active member of a room that a new top-level message was
 * posted, so the unread numbers go up on every page and not only where the
 * room is open. Sent on each member's own channel; it holds ids and never
 * anything of the message itself.
 */
export const UNREAD_SIGNAL_EVENT = 'message:unread';

export type UnreadSignal = {
  space_id: string;
  message_id: string;
  user_id: string;
  parent_id: string | null;
  has_mention: boolean;
};

type PostedMessage = Pick<typeof messages.$inferSelect, 'id' | 'org_id' | 'space_id' | 'user_id' | 'parent_id' | 'content' | 'metadata'>;

/** Reads of the members while access keeps changing, before the signal is given up. */
const MAX_MEMBER_READS = 5;

/** The room's active members now, and whether each is in a group named by `handles`. One query. */
async function activeRoomMembers(orgId: string, spaceId: string, handles: string[]) {
  const inNamedGroup = handles.length === 0 ? sql<boolean>`false` : sql<boolean>`EXISTS (SELECT 1 FROM ${userGroupMembers}
    INNER JOIN ${userGroups} ON ${userGroups.id} = ${userGroupMembers.group_id}
    WHERE ${userGroupMembers.user_id} = ${spaceMembers.user_id} AND ${userGroups.org_id} = ${orgId} AND ${inArray(userGroups.handle, handles)})`;
  return db.select({ user_id: spaceMembers.user_id, role: orgMembers.role, kind: users.kind, in_named_group: inNamedGroup })
    .from(spaceMembers)
    .innerJoin(spaces, and(eq(spaces.id, spaceMembers.space_id), eq(spaces.org_id, orgId), eq(spaces.is_archived, false)))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, spaceMembers.user_id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .where(eq(spaceMembers.space_id, spaceId));
}

async function send(message: PostedMessage): Promise<void> {
  // What GET /api/spaces/unread leaves out is not announced either.
  if (message.parent_id || (message.metadata as { kind?: unknown } | null)?.kind === 'system_note' || isHiddenMessage(message.metadata)) return;

  const { userIds, here, all } = parseMentions(conversationText(message.content));
  const named = new Set(userIds);
  const handles = [...new Set(plainHandles(message.content).filter((handle) => !BROADCAST_HANDLES.includes(handle)))];

  let members: Awaited<ReturnType<typeof activeRoomMembers>> = [];
  for (let read = 1; ; read += 1) {
    const generation = captureRealtimeAccessGeneration();
    members = await activeRoomMembers(message.org_id, message.space_id, handles);
    // Someone lost access while the members were read: read them again.
    if (isRealtimeAccessGenerationCurrent(generation)) break;
    if (read === MAX_MEMBER_READS) return;
  }

  // @all and @here follow lib/chat-broadcast.ts: from a full human member, to people.
  const sender = members.find((member) => member.user_id === message.user_id);
  const mayBroadcast = (here || all) && sender?.kind === 'human' && sender.role !== 'guest';
  for (const member of members) {
    const broadcast = mayBroadcast && member.kind === 'human' && (all || getUserStatus(message.org_id, member.user_id) === 'online');
    const signal: UnreadSignal = {
      space_id: message.space_id,
      message_id: message.id,
      user_id: message.user_id,
      parent_id: message.parent_id,
      has_mention: member.user_id !== message.user_id && (named.has(member.user_id) || member.in_named_group || broadcast),
    };
    emitToUser(message.org_id, member.user_id, UNREAD_SIGNAL_EVENT, signal);
  }
}

/** Does not hold up or fail the message's own delivery: a page that misses a signal is right again on its next read. */
export function sendUnreadSignals(message: PostedMessage): void {
  if (!getIO()) return;
  void send(message).catch(() => {
    console.warn('[unread-signal] could not tell the members of a room about a new message');
  });
}
