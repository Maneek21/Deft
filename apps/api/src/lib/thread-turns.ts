/**
 * What counts as someone's turn in a conversation, shared by the two rules that
 * say who a reply without a mention is for: Defty (defty-thread-follow.ts) and
 * a connected agent (employee-thread-follow.ts).
 */
import { and, eq, inArray, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { leadingNativeMentions } from '@deft/shared';
import { agentEmployees, messages, orgMembers, users } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { peopleViewer } from './people-visibility.js';
import { personVisibleSql } from './people-visibility-sql.js';
import { conversationText, plainHandles } from './conversation-text.js';
import { parseMentions } from './mentions.js';
import { toPlainText } from './plain-text.js';

/**
 * Lines Deft writes under Defty's name about a request, not Defty answering or
 * asking something: where a question was sent, that an agent is at its limit or
 * stopped, that no AI is set up. Known by what the server recorded on them.
 */
const NOTICE_KINDS = ['system_note', 'defty_provider_unavailable', 'defty_reply_failed'];

export function isDeftNotice(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const { kind, defty_notice: notice } = metadata as Record<string, unknown>;
  return (typeof kind === 'string' && NOTICE_KINDS.includes(kind)) || notice != null;
}

/** `isDeftNotice` in SQL, over a message's `metadata` column. */
export const isDeftNoticeSql = (metadata: SQLWrapper): SQL => sql`(coalesce(${metadata}->>'kind', '') IN (${sql.join(NOTICE_KINDS.map((kind) => sql`${kind}`), sql`, `)})
  OR ${metadata}->>'defty_notice' IS NOT NULL)`;

/** Delivery states, including old sent/queued lines, belong in chat only.
 * Other notices (for example a private explanation about a document) remain readable. */
export const isConversationMessageSql = (metadata: SQLWrapper): SQL => sql`${metadata}->>'kind' IS DISTINCT FROM 'system_note'`;

/** Work steps kept for an agent carry `metadata.hidden = true` and do not count for people. */
export const isHiddenMessage = (metadata: unknown): boolean =>
  Boolean(metadata && typeof metadata === 'object' && (metadata as { hidden?: unknown }).hidden === true);

export const isNotHiddenMessageSql = (metadata: SQLWrapper): SQL => sql`${metadata}->'hidden' IS DISTINCT FROM 'true'::jsonb`;

/**
 * Messages of a chat that count as unread or stand as its last one: top-level,
 * not deleted, no delivery line of Deft and no work step. These are, word for
 * word, the conditions of message_counted_org_space_created_idx, so a count
 * reads no message's metadata; another way to say one of them, or a parameter
 * for `false`, would.
 */
export const countedMessageSql = (): SQL => and(
  isNull(messages.parent_id), sql`${messages.is_deleted} = false`,
  isConversationMessageSql(messages.metadata), isNotHiddenMessageSql(messages.metadata),
)!;

export const THREAD_TURN_LIMIT = 50;

/** Stored mentions still identify the addressee when the native picker is off. */
export function threadMentions(content: string) {
  content = conversationText(content);
  const parsed = parseMentions(content);
  if (process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true') return parsed;
  const ids = new Set(parsed.userIds);
  for (const ref of leadingNativeMentions(content)) if (ref.resource_type === 'person') ids.add(ref.resource_id);
  return { ...parsed, userIds: [...ids] };
}

/** The root is how every thread post is stored. Only choosing a particular
 * reply gives an addressee, and an explicit mention wins over that choice. */
export function directReply(parent: { id: string; user_id: string; metadata: unknown }, rootId: string, content: string, actorId: string) {
  if (parent.id === rootId || parent.user_id === actorId || isDeftNotice(parent.metadata)) return null;
  // Let the thread resolve a leading name against the participating writers.
  if (openingName(content) || isSimpleThanks(content)) return null;
  const mentions = threadMentions(content);
  if (mentions.userIds.length || mentions.here || mentions.all || plainHandles(content).length) return null;
  return { userId: parent.user_id, metadata: { reply_to_message_id: parent.id } };
}

/** Recover that choice from the same live, visible turns as the rest of the thread. */
export function threadRecipients(turns: readonly { id: string; userId: string; metadata: unknown; content: string }[]) {
  const authors = new Map(turns.map(turn => [turn.id, turn.userId]));
  return new Map(turns.map(turn => {
    const mentions = threadMentions(turn.content);
    const replyId = (turn.metadata as { reply_to_message_id?: string } | null)?.reply_to_message_id;
    const to = replyId && authors.get(replyId);
    if (to && to !== turn.userId) mentions.userIds.push(to);
    return [turn.id, mentions] as const;
  }));
}

const OPENERS = new Set(['no', 'yes', 'so', 'ok', 'okay', 'well', 'wait', 'sure', 'thanks', 'please', 'hey', 'hi', 'hello']);

/** Only a name at the start can change the addressee. Later names and
 * closing courtesies are ordinary prose. */
export function openingName(content: string): string | null {
  const text = toPlainText(conversationText(content));
  const name = text.match(/^([\p{L}\p{M}\p{N}_'’-]+)\s*[:,]/u)?.[1]?.toLowerCase();
  return name && !OPENERS.has(name) ? name : null;
}

export function isSimpleThanks(content: string): boolean {
  return /^(?:thanks|thank you)[!.]*$/iu.test(toPlainText(content));
}

export const GROUP_FOLLOW_MS = 24 * 60 * 60 * 1000;

/** Only a visible writer or mention in this conversation can be addressed by first name. */
export async function participantNames(
  orgId: string, actorId: string, contents: readonly string[], participantIds: readonly string[],
  executor: Pick<CoreDatabaseTransaction, 'select'>, includeAgents = false,
): Promise<string[]> {
  if (!contents.some(openingName)) return [];
  const ids = [...new Set(participantIds)].filter((id) => id !== actorId);
  if (!ids.length) return [];
  const viewer = await peopleViewer(orgId, actorId, executor);
  const people = await executor.select({ name: users.name }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true),
      eq(users.kind, 'human'), eq(users.is_agent, false), inArray(orgMembers.user_id, ids), personVisibleSql(viewer, users.id)));
  if (includeAgents) {
    // Defty must also yield to a named employee, even if that employee
    // cannot answer. Its users.name may predate a rename.
    const agents = await executor.select({ name: agentEmployees.name }).from(agentEmployees)
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false),
        inArray(agentEmployees.user_id, ids), personVisibleSql(viewer, agentEmployees.user_id)));
    people.push(...agents);
  }
  return people.flatMap((person) => person.name?.trim().split(/\s+/)[0] || []);
}
