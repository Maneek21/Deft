import { and, desc, eq, lte, ne, or, sql } from 'drizzle-orm';
import { messages, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { DEFTY_EMAIL } from './defty-identity.js';
import { parseMentions } from './mentions.js';
import { toPlainText } from './plain-text.js';
import { isAgentSilentNotice } from './message-notice.js';
import { removeLegacyMentionTokens } from './legacy-mention-tokens.js';

const THREAD_FOLLOW_WINDOW_MS = 30 * 60 * 1000;
const THREAD_SPACE_TYPES = new Set(['public', 'private', 'group_dm']);
const DEFTY_HANDLE_TOKENS = new Set(['defty', 'deft', 'agent']);

/**
 * Returns true when plain chat text (outside fenced/inline code and structured
 * mention markup) explicitly addresses a `@handle` other than Defty's own
 * aliases (`@defty`, `@deft`, `@agent`). Used to suppress implicit Defty
 * thread follow-up when a user addresses an unavailable or rollback-disabled
 * handle like `@claude` or `@chatgpt`.
 */
export function hasExplicitNonDeftyHandleMention(content: string): boolean {
  const withoutCode = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ');
  const plain = removeLegacyMentionTokens(withoutCode);
  // Exclude email addresses (prefix char or `.domain` label after handle),
  // while matching sentence-ending punctuation like "Please check this @claude.".
  const re = /(^|[^\p{L}\p{M}\p{N}_.-])@([a-z0-9][a-z0-9_-]*)(?![\p{L}\p{M}\p{N}_-])(?!\.[a-z0-9])/giu;
  for (const match of plain.matchAll(re)) {
    const token = (match[2] ?? '').toLowerCase();
    if (!token || DEFTY_HANDLE_TOKENS.has(token)) continue;
    return true;
  }
  return false;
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
}

export interface ThreadFollowContext {
  deftyUserId: string;
  authorIsHuman: boolean;
  latest: { userId: string; createdAt: Date; metadata?: unknown; routedHandle?: string | null } | null;
  pending: { requesterId: string; createdAt: Date; resolvedAt: unknown } | null;
  participantFirstNames?: string[];
}

/**
 * Extracts a normalized workspace route handle (e.g. `claude`, `chatgpt`) from
 * a Defty message's metadata, or `null` if the reply used default Defty.
 */
export function extractRoutedHandleFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  const direct = typeof record.routed_handle === 'string' ? record.routed_handle.trim().toLowerCase() : '';
  if (direct) return direct;
  const nested = record.agent_run_details;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedHandle = (nested as Record<string, unknown>).routed_handle;
    if (typeof nestedHandle === 'string' && nestedHandle.trim()) {
      return nestedHandle.trim().toLowerCase();
    }
  }
  return null;
}

/**
 * Looks up the latest non-deleted Defty message in a thread and returns its
 * routed handle (`routed_handle`) when that thread is bound to a workspace
 * handle route, or `null` if the latest Defty turn used default Defty (or no
 * Defty turn exists yet).
 */
export async function resolveThreadRoutedHandle(
  orgId: string,
  spaceId: string,
  parentId: string,
  executor: Pick<CoreDatabaseTransaction, 'select'> = db,
): Promise<string | null> {
  if (!orgId || !spaceId || !parentId) return null;
  const [defty] = await executor
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, DEFTY_EMAIL))
    .limit(1);
  if (!defty) return null;

  const [latestDefty] = await executor
    .select({ metadata: messages.metadata })
    .from(messages)
    .where(and(
      eq(messages.org_id, orgId),
      eq(messages.space_id, spaceId),
      eq(messages.user_id, defty.id),
      eq(messages.is_deleted, false),
      or(eq(messages.id, parentId), eq(messages.parent_id, parentId)),
    ))
    .orderBy(desc(messages.created_at), desc(messages.id))
    .limit(1);

  return extractRoutedHandleFromMetadata(latestDefty?.metadata);
}

interface ThreadFollowDependencies {
  loadContext: (input: ThreadFollowInput) => Promise<ThreadFollowContext | null>;
  now: () => Date;
}

function isRecent(createdAt: Date, now: Date): boolean {
  const age = now.getTime() - createdAt.getTime();
  return Number.isFinite(age) && age >= 0 && age < THREAD_FOLLOW_WINDOW_MS;
}

/** Continue a human's turn only while Defty is directly engaged or awaiting their answer. */
export async function shouldFollowThread(
  input: ThreadFollowInput,
  dependencies: Partial<ThreadFollowDependencies> = {},
): Promise<boolean> {
  if (!input.parentId || !THREAD_SPACE_TYPES.has(input.spaceType) || input.mentionsHuman) return false;
  if (isAgentSilentNotice(input.notice)) return false;
  const context = await (dependencies.loadContext ?? loadThreadFollowContext)(input);
  if (!context || !context.authorIsHuman || context.deftyUserId === input.authorId) return false;
  // A reply addressed to a different employee, an unavailable/disabled @handle,
  // or to @here / @all belongs to that target rather than implicit Defty follow-up.
  const mentioned = parseMentions(input.content);
  if (mentioned.here || mentioned.all || mentioned.userIds.some(id => id !== context.deftyUserId)) return false;
  if (hasExplicitNonDeftyHandleMention(input.content)) return false;
  const addressedName = toPlainText(input.content).match(/^([^\s,:]+)\s*[:,]/u)?.[1]?.toLowerCase();
  if (addressedName && context.participantFirstNames?.some(name => name.toLowerCase() === addressedName)) return false;
  const now = (dependencies.now ?? (() => new Date()))();
  if (context.latest?.userId === context.deftyUserId && isRecent(context.latest.createdAt, now)) return true;
  return Boolean(context.pending && !context.pending.resolvedAt
    && context.pending.requesterId === input.authorId && isRecent(context.pending.createdAt, now));
}

/** Reads with `executor`, which may be the transaction that inserted the
 * trigger message (it sees its own uncommitted row). */
export async function loadThreadFollowContext(
  input: ThreadFollowInput,
  executor: Pick<CoreDatabaseTransaction, 'select' | 'selectDistinct'> = db,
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
  const [[latest], [pendingMessage], participants] = await Promise.all([
    executor.select({ userId: messages.user_id, createdAt: messages.created_at, metadata: messages.metadata }).from(messages)
      .where(threadScope).orderBy(desc(messages.created_at), desc(messages.id)).limit(1),
    executor.select({ metadata: messages.metadata }).from(messages)
      .where(and(threadScope, eq(messages.user_id, defty.id),
        sql`${messages.metadata}->'defty_pending'->>'kind' = 'action_draft'`))
      .orderBy(desc(messages.created_at), desc(messages.id)).limit(1),
    executor.selectDistinct({ name: users.name }).from(messages)
      .innerJoin(users, eq(messages.user_id, users.id))
      .where(and(threadScope, ne(users.id, input.authorId), ne(users.id, defty.id))),
  ]);

  const metadata = pendingMessage?.metadata as Record<string, unknown> | undefined;
  const draft = metadata?.defty_pending as Record<string, unknown> | undefined;
  let pending: ThreadFollowContext['pending'] = null;
  if (draft && typeof draft.request_message_id === 'string' && typeof draft.created_at === 'string') {
    const [request] = await executor.select({ userId: messages.user_id }).from(messages)
      .where(and(eq(messages.id, draft.request_message_id), eq(messages.org_id, input.orgId),
        eq(messages.space_id, input.spaceId), eq(messages.is_deleted, false))).limit(1);
    if (request) pending = { requesterId: request.userId, createdAt: new Date(draft.created_at),
      resolvedAt: metadata?.defty_pending_resolved_at };
  }
  return { deftyUserId: defty.id, authorIsHuman: trigger.kind === 'human' && !trigger.isAgent,
    latest: latest
      ? {
        userId: latest.userId,
        createdAt: latest.createdAt,
        metadata: latest.metadata,
        routedHandle: extractRoutedHandleFromMetadata(latest.metadata),
      }
      : null,
    pending, participantFirstNames: participants.flatMap(({ name }) => {
      const firstName = name?.trim().split(/\s+/)[0];
      return firstName ? [firstName] : [];
    }) };
}
