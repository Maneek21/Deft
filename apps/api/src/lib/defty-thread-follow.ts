import { and, desc, eq, lte, ne, not, or } from 'drizzle-orm';
import { messages, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { DEFTY_EMAIL, DEFTY_NAME } from './defty-identity.js';
import { isAgentSilentNotice } from './message-notice.js';
import { conversationText, plainHandles } from './conversation-text.js';
import { GROUP_FOLLOW_MS, isDeftNoticeSql, isSimpleThanks, openingName, participantNames, threadMentions, threadRecipients, THREAD_TURN_LIMIT } from './thread-turns.js';

const PENDING_WINDOW_MS = 30 * 60 * 1000;
const THREAD_SPACE_TYPES = new Set(['public', 'private', 'group_dm']);
const DEFTY_HANDLE_TOKENS = new Set(['defty', 'deft', 'agent']);

/**
 * Returns true when plain chat text (outside fenced/inline code and structured
 * mention markup) explicitly addresses a `@handle` other than Defty's own
 * aliases (`@defty`, `@deft`, `@agent`). Used to suppress implicit Defty
 * thread follow-up when a user addresses an unconnected or other-agent handle
 * like `@claude` or `@chatgpt`.
 */
export function hasExplicitNonDeftyHandleMention(content: string): boolean {
  return plainHandles(content).some(token => !isDeftyAlias(token));
}

export function isDeftyAlias(token: string): boolean {
  return DEFTY_HANDLE_TOKENS.has(token);
}

export interface ThreadFollowInput {
  orgId: string;
  spaceId: string;
  triggerMessageId: string;
  spaceType: string;
  parentId: string | null;
  authorId: string;
  content: string;
  mentionsHuman: boolean;
  /** A notice the reply records (message-notice.ts): Defty never follows one. */
  notice?: string | null;
  /** The reply already goes to a connected agent (employee-thread-follow.ts): one of the two answers, never both. */
  followedByAgent?: boolean;
}

export interface ThreadFollowContext {
  deftyUserId: string;
  authorIsHuman: boolean;
  /** The newest turn: Deft's own lines about a request are none (thread-turns.ts). */
  latest: { userId: string; createdAt: Date; metadata?: unknown } | null;
  pending: { requesterId: string; createdAt: Date; resolvedAt: unknown } | null;
  participantFirstNames?: string[];
  group?: boolean;
}

interface ThreadFollowDependencies {
  loadContext: (input: ThreadFollowInput) => Promise<ThreadFollowContext | null>;
  now: () => Date;
}

function isRecent(createdAt: Date, now: Date): boolean {
  const age = now.getTime() - createdAt.getTime();
  return Number.isFinite(age) && age >= 0 && age < PENDING_WINDOW_MS;
}

/** Continue a human's turn only while Defty is directly engaged or awaiting their answer. */
export async function shouldFollowThread(
  input: ThreadFollowInput,
  dependencies: Partial<ThreadFollowDependencies> = {},
): Promise<boolean> {
  if (!input.parentId || !THREAD_SPACE_TYPES.has(input.spaceType) || input.mentionsHuman) return false;
  if (isAgentSilentNotice(input.notice) || input.followedByAgent || isSimpleThanks(input.content)) return false;
  const context = await (dependencies.loadContext ?? loadThreadFollowContext)(input);
  if (!context || !context.authorIsHuman || context.deftyUserId === input.authorId) return false;
  // A reply addressed to a different employee, an unconnected `@handle`,
  // or to @here / @all belongs to that target rather than implicit Defty follow-up.
  const mentioned = threadMentions(input.content);
  if (mentioned.here || mentioned.all || mentioned.userIds.some(id => id !== context.deftyUserId)) return false;
  if (hasExplicitNonDeftyHandleMention(input.content)) return false;
  const addressedName = openingName(input.content);
  if (addressedName && addressedName !== DEFTY_NAME.toLowerCase() && context.participantFirstNames?.some(name => name.toLowerCase() === addressedName)) return false;
  const now = (dependencies.now ?? (() => new Date()))();
  if (context.latest?.userId === context.deftyUserId) {
    return addressedName === DEFTY_NAME.toLowerCase() || !context.group
      || now.getTime() - context.latest.createdAt.getTime() <= GROUP_FOLLOW_MS;
  }
  return Boolean(context.pending && !context.pending.resolvedAt
    && context.pending.requesterId === input.authorId && isRecent(context.pending.createdAt, now));
}

/** Reads with `executor`, which may be the transaction that inserted the
 * trigger message (it sees its own uncommitted row). */
export async function loadThreadFollowContext(
  input: ThreadFollowInput,
  executor: Pick<CoreDatabaseTransaction, 'select'> = db,
): Promise<ThreadFollowContext | null> {
  if (!input.parentId) return null;
  // The just-inserted trigger is also the cutoff. Reading a whole thread after
  // insertion would mistake that human message for the newest prior message.
  const [[trigger], [parent], [defty]] = await Promise.all([
    executor.select({ createdAt: messages.created_at, kind: users.kind, isAgent: users.is_agent, spaceType: spaces.type })
      .from(messages)
      .innerJoin(users, eq(messages.user_id, users.id))
      .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, input.orgId)))
      .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, input.authorId)))
      .where(and(eq(messages.id, input.triggerMessageId), eq(messages.org_id, input.orgId),
        eq(messages.space_id, input.spaceId), eq(messages.user_id, input.authorId),
        eq(messages.parent_id, input.parentId), eq(messages.is_deleted, false)))
      .limit(1),
    executor.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.id, input.parentId), eq(messages.org_id, input.orgId),
        eq(messages.space_id, input.spaceId), eq(messages.is_deleted, false))).limit(1),
    executor.select({ id: users.id }).from(users).where(eq(users.email, DEFTY_EMAIL)).limit(1),
  ]);
  if (!trigger || !parent || !defty || trigger.spaceType !== input.spaceType) return null;

  const threadScope = and(eq(messages.org_id, input.orgId), eq(messages.space_id, input.spaceId),
    eq(messages.is_deleted, false), lte(messages.created_at, trigger.createdAt),
    ne(messages.id, input.triggerMessageId),
    or(eq(messages.id, input.parentId), eq(messages.parent_id, input.parentId)));
  const recent = await executor.select({
    id: messages.id, userId: messages.user_id, createdAt: messages.created_at, metadata: messages.metadata,
    content: messages.content, kind: users.kind, isAgent: users.is_agent,
  }).from(messages)
    .innerJoin(users, eq(users.id, messages.user_id))
    .where(and(threadScope, not(isDeftNoticeSql(messages.metadata))))
    .orderBy(desc(messages.created_at), desc(messages.id)).limit(THREAD_TURN_LIMIT);
  const recipients = threadRecipients(recent);
  const asked = (turn: typeof recent[number]) => recipients.get(turn.id)!.userIds.includes(defty.id)
    || /<@agent\|Defty?>/i.test(conversationText(turn.content));
  if (!recent.some(turn => turn.userId === defty.id || asked(turn))) return null;
  const participantFirstNames = await participantNames(input.orgId, input.authorId,
    [input.content, ...recent.map(turn => turn.content)],
    recent.flatMap(turn => [turn.userId, ...recipients.get(turn.id)!.userIds]), executor, true);
  const group = recent.some(turn => turn.kind === 'human' && !turn.isAgent && turn.userId !== input.authorId);
  const deftyName = DEFTY_NAME.toLowerCase();
  const pendingMessage = recent.find((turn) => turn.userId === defty.id
    && (turn.metadata as { defty_pending?: { kind?: string } } | null)?.defty_pending?.kind === 'action_draft');

  // A question to Defty can still be waiting for its first answer. Another
  // agent's answer or a new addressee ends even a pending Defty turn.
  let latest: ThreadFollowContext['latest'] = null;
  let changedRecipient = false;
  let otherPersonSpoke = false;
  for (const turn of recent) {
    if (turn.userId === defty.id) {
      if (!otherPersonSpoke) latest = { userId: turn.userId, createdAt: turn.createdAt, metadata: turn.metadata };
      break;
    }
    const mentions = recipients.get(turn.id)!;
    const askedDefty = asked(turn);
    const name = openingName(turn.content);
    if (turn.isAgent || turn.kind === 'agent' || mentions.here || mentions.all
      || mentions.userIds.some((id) => id !== defty.id && !(askedDefty && id === 'agent'))
      || hasExplicitNonDeftyHandleMention(turn.content)
      || (name && name !== deftyName && participantFirstNames.some(person => person.toLowerCase() === name))) {
      changedRecipient = true;
      break;
    }
    if (askedDefty || name === deftyName) {
      if (!otherPersonSpoke || turn.userId === input.authorId) latest = { userId: defty.id, createdAt: turn.createdAt };
      break;
    }
    if (turn.userId !== input.authorId) otherPersonSpoke = true;
  }

  const metadata = pendingMessage?.metadata as Record<string, unknown> | undefined;
  const draft = metadata?.defty_pending as Record<string, unknown> | undefined;
  let pending: ThreadFollowContext['pending'] = null;
  if (!changedRecipient && draft && typeof draft.request_message_id === 'string' && typeof draft.created_at === 'string') {
    const [request] = await executor.select({ userId: messages.user_id }).from(messages)
      .where(and(eq(messages.id, draft.request_message_id), eq(messages.org_id, input.orgId),
        eq(messages.space_id, input.spaceId), eq(messages.is_deleted, false))).limit(1);
    if (request) pending = { requesterId: request.userId, createdAt: new Date(draft.created_at),
      resolvedAt: metadata?.defty_pending_resolved_at };
  }
  return { deftyUserId: defty.id, authorIsHuman: trigger.kind === 'human' && !trigger.isAgent,
    latest: openingName(input.content) === deftyName ? { userId: defty.id, createdAt: trigger.createdAt } : latest,
    pending, group, participantFirstNames };
}
