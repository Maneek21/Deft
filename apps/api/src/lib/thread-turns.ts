/**
 * What counts as someone's turn in a conversation, shared by the two rules that
 * say who a reply without a mention is for: Defty (defty-thread-follow.ts) and
 * a connected agent (employee-thread-follow.ts).
 */
import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { leadingNativeMentions } from '@deft/shared';
import { orgMembers, users } from '@deft/db/schema';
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
export function directReply(parent: { id: string; user_id: string; metadata: unknown }, rootId: string, content: string) {
  if (parent.id === rootId || isDeftNotice(parent.metadata)) return null;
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
    if (to) mentions.userIds.push(to);
    return [turn.id, mentions] as const;
  }));
}

const OPENERS = new Set(['no', 'yes', 'so', 'ok', 'okay', 'well', 'wait', 'sure', 'thanks', 'please', 'hey', 'hi', 'hello']);

/** A vocative at either end. Allow a short greeting in any language. */
export function openingName(content: string): string | null {
  const text = toPlainText(conversationText(content))
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+/gu, ' ').trim();
  const name = (text.match(/,\s*([\p{L}\p{M}'’-]+)[?!.。！？]*$/u)?.[1]
    ?? text.match(/^(?:[\p{L}\p{M}'’-]+,?\s+){0,2}([\p{L}\p{M}'’-]+?)\s*[:,—–-](?:\s|$)/u)?.[1]
    ?? text.match(/^([\p{L}\p{M}'’-]+)\s+(?:can|could|will|would)\s+you\b/iu)?.[1])?.toLowerCase();
  return name && !OPENERS.has(name) ? name : null;
}

export const GROUP_FOLLOW_MS = 24 * 60 * 60 * 1000;

/** Only a visible writer or mention in this conversation can be addressed by first name. */
export async function participantNames(
  orgId: string, actorId: string, contents: readonly string[], participantIds: readonly string[],
  executor: Pick<CoreDatabaseTransaction, 'select'>,
): Promise<string[]> {
  if (!contents.some(openingName)) return [];
  const ids = [...new Set(participantIds)].filter((id) => id !== actorId);
  if (!ids.length) return [];
  const viewer = await peopleViewer(orgId, actorId, executor);
  const people = await executor.select({ name: users.name }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true),
      eq(users.kind, 'human'), eq(users.is_agent, false), inArray(orgMembers.user_id, ids), personVisibleSql(viewer, users.id)));
  return people.flatMap((person) => person.name?.trim().split(/\s+/)[0] || []);
}
