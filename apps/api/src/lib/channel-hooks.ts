/**
 * Incoming channel webhooks (167 HOOKS H1).
 *
 * An owner or admin makes a hook for one public or private channel. Outside
 * tools post Slack-style JSON to `POST /api/hooks/:id/:token`, and the text
 * lands in that channel as one message from the hook's own sender: a system
 * user with no email, no password and no workspace or channel membership, so
 * it can't sign in, be mentioned or be messaged.
 *
 * A post wakes no one: it creates no notification, attention item, agent
 * action, wake or mention job, and the server never fetches a URL in it.
 * Text is converted by `slackPayloadToMarkdown` (@deft/shared), which keeps
 * literal text inert, and a converted post over MAX_MESSAGE_CONTENT_LENGTH is
 * refused, never cut.
 *
 * The token is `dhk_` + 32 random bytes in base64url. Only its sha256 is
 * stored; it is checked in constant time, with the same work for an unknown
 * id. The lookup by id is the only query not scoped to a workspace; every
 * later read and write uses the hook's org_id.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { channelHooks, type ChannelHookRow } from '@deft/db/channel-hooks';
import { messages, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { MAX_MESSAGE_CONTENT_LENGTH, MESSAGE_TOO_LONG_RESPONSE, slackPayloadToMarkdown } from '@deft/shared';
import { db } from './db.js';
import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import {
  HOOK_TOKEN_PREFIX,
  HookAllowance,
  channelHookLimits,
  generateHookToken,
  hashHookToken,
  hookTokenLast4,
  type AllowanceAnswer,
} from './channel-hook-core.js';

export * from './channel-hook-core.js';

const HOOK_SPACE_TYPES = ['public', 'private'] as const;
const NAME_MAX = 80;
// Compared against when the id is unknown, so both paths do the same work.
const DUMMY_HASH = createHash('sha256').update(`${HOOK_TOKEN_PREFIX}not-a-hook`).digest();

const hookAllowance = new HookAllowance({ perMinute: 60, burst: 20 });
const orgAllowance = new HookAllowance({ perMinute: 300, burst: 300 });

/** Per hook (after the token check), then per workspace. */
export function takeChannelHookAllowance(hook: Pick<ChannelHookRow, 'id' | 'org_id' | 'token_hash'>): AllowanceAnswer {
  const limits = channelHookLimits();
  const perHook = hookAllowance.take(hook.id, { perMinute: limits.hookPerMinute, burst: limits.hookBurst });
  if (!perHook.ok) {
    // A post that found the hook before a revoke may get here after it.
    if (!revokedHooks.has(hook.id)) {
      if (drainedHooks.size >= 10_000) drainedHooks.clear();
      drainedHooks.set(hook.id, hook.token_hash);
    }
    return perHook;
  }
  return orgAllowance.take(hook.org_id, { perMinute: limits.orgPerMinute, burst: limits.orgPerMinute });
}

/** Hooks whose own allowance ran out, with the hash of their token. */
const drainedHooks = new Map<string, string>();

/** Hooks revoked in this process, never answered from drainedHooks again.
 * Cleared when it grows large: a revoked hook's lookup is a 404 anyway, and
 * the set only closes the moment between a post's lookup and its count. */
const revokedHooks = new Set<string>();

function noteRevoked(hookId: string) {
  if (revokedHooks.size >= 10_000) revokedHooks.clear();
  revokedHooks.add(hookId);
  drainedHooks.delete(hookId);
}

/**
 * A hook that has used up its own allowance is answered 429 from memory,
 * before any database lookup, when the request carries that hook's token.
 * Only the token's holder could have used the allowance up, and any other
 * token still gets the ordinary lookup and its one 404. Null means carry on.
 */
export function drainedHookAnswer(hookId: string, token: string): AllowanceAnswer | null {
  const storedHash = drainedHooks.get(hookId);
  if (storedHash === undefined || revokedHooks.has(hookId)) return null;
  const limits = channelHookLimits();
  const answer = hookAllowance.peek(hookId, { perMinute: limits.hookPerMinute, burst: limits.hookBurst });
  if (answer.ok) {
    drainedHooks.delete(hookId);
    return null;
  }
  const given = createHash('sha256').update(token).digest();
  const stored = /^[0-9a-f]{64}$/.test(storedHash) ? Buffer.from(storedHash, 'hex') : DUMMY_HASH;
  return timingSafeEqual(stored, given) ? answer : null;
}

// ─── admin ────────────────────────────────────────────────────────────────

export type HookAnswer = { status: 400 | 404 | 410; error: string; code: string };
const CHANNEL_NOT_FOUND: HookAnswer = { status: 404, error: 'Channel not found', code: 'SPACE_NOT_FOUND' };

/** The channel, if this owner or admin may manage its hooks: a public or
 * private channel in their workspace, and a private one only if they are in
 * it. DMs and group DMs never have hooks. */
export async function channelForHookAdmin(orgId: string, userId: string, spaceId: string) {
  const [space] = await db.select({ id: spaces.id, type: spaces.type, is_archived: spaces.is_archived })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId), inArray(spaces.type, [...HOOK_SPACE_TYPES])))
    .limit(1);
  if (!space) return null;
  if (space.type === 'private') {
    const [member] = await db.select({ user_id: spaceMembers.user_id }).from(spaceMembers)
      .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, userId)))
      .limit(1);
    if (!member) return null;
  }
  return space;
}

const listColumns = {
  id: channelHooks.id,
  name: channelHooks.name,
  token_last4: channelHooks.token_last4,
  created_by: channelHooks.created_by,
  created_by_name: users.name,
  created_at: channelHooks.created_at,
  last_used_at: channelHooks.last_used_at,
  revoked_at: channelHooks.revoked_at,
};

/** Active hooks, and hooks revoked in the last 30 days (they stay listed so
 * admins can see what stopped). Never the token or its hash. */
export async function listChannelHooks(orgId: string, spaceId: string) {
  return db.select(listColumns)
    .from(channelHooks)
    .leftJoin(users, eq(users.id, channelHooks.created_by))
    .where(and(
      eq(channelHooks.org_id, orgId),
      eq(channelHooks.space_id, spaceId),
      or(isNull(channelHooks.revoked_at), gt(channelHooks.revoked_at, sql`now() - interval '30 days'`)),
    ))
    .orderBy(desc(channelHooks.created_at));
}

/** A name for a hook, or why not. Names that read as Deft's own agent are refused. */
export async function checkHookName(orgId: string, raw: unknown): Promise<{ name: string } | HookAnswer> {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > NAME_MAX) {
    return { status: 400, error: `Give the webhook a name of 1 to ${NAME_MAX} characters`, code: 'VALIDATION_ERROR' };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) {
    return { status: 400, error: 'The name cannot hold line breaks or control characters', code: 'VALIDATION_ERROR' };
  }
  const [org] = await db.select({ agent_name: orgs.agent_name }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  const reserved = new Set(['defty', 'deft', (org?.agent_name ?? '').trim().toLowerCase()].filter(Boolean));
  if (reserved.has(name.toLowerCase())) {
    return { status: 400, error: 'That name belongs to the workspace\'s AI assistant. Choose another.', code: 'RESERVED_NAME' };
  }
  return { name };
}

/** Makes the hook and its sender in one transaction. The token is returned
 * here only, once. */
export async function createChannelHook(opts: { orgId: string; spaceId: string; name: string; actorId: string }) {
  const token = generateHookToken();
  const hookId = randomUUID();
  const senderId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ id: senderId, name: opts.name, kind: 'system', is_agent: false, email: null, password_hash: null });
    await tx.insert(channelHooks).values({
      id: hookId,
      org_id: opts.orgId,
      space_id: opts.spaceId,
      name: opts.name,
      sender_user_id: senderId,
      token_hash: hashHookToken(token),
      token_last4: hookTokenLast4(token),
      created_by: opts.actorId,
    });
  });
  const [hook] = await db.select(listColumns).from(channelHooks)
    .leftJoin(users, eq(users.id, channelHooks.created_by))
    .where(and(eq(channelHooks.id, hookId), eq(channelHooks.org_id, opts.orgId)))
    .limit(1);
  return { hook: hook!, token, url: `/api/hooks/${hookId}/${token}` };
}

/** Revokes a hook in this channel. True when the hook exists here (revoking
 * twice is fine). It waits for a post holding the hook's row to finish, and
 * stamps the time after that wait. */
export async function revokeChannelHook(opts: { orgId: string; spaceId: string; hookId: string; actorId: string }): Promise<boolean> {
  // A revoked token gets the one 404 at once, not a 429 from memory. After
  // the update, noteRevoked also clears an entry a post in flight added.
  drainedHooks.delete(opts.hookId);
  const updated = await db.update(channelHooks)
    .set({ revoked_at: sql`clock_timestamp()`, revoked_by: opts.actorId, updated_at: sql`clock_timestamp()` })
    .where(and(
      eq(channelHooks.id, opts.hookId),
      eq(channelHooks.org_id, opts.orgId),
      eq(channelHooks.space_id, opts.spaceId),
      isNull(channelHooks.revoked_at),
    ))
    .returning({ id: channelHooks.id });
  if (updated.length > 0) {
    noteRevoked(opts.hookId);
    return true;
  }
  const [existing] = await db.select({ id: channelHooks.id }).from(channelHooks)
    .where(and(eq(channelHooks.id, opts.hookId), eq(channelHooks.org_id, opts.orgId), eq(channelHooks.space_id, opts.spaceId)))
    .limit(1);
  // Already revoked, perhaps by a request that hasn't marked it yet.
  if (existing) noteRevoked(opts.hookId);
  return Boolean(existing);
}

// ─── posting ──────────────────────────────────────────────────────────────

/** The hook for this id and token, or null. One answer for an unknown id, a
 * wrong token and a revoked hook. */
export async function findChannelHook(hookId: string, token: string): Promise<ChannelHookRow | null> {
  const [row] = hookId.length <= 64
    ? await db.select().from(channelHooks).where(eq(channelHooks.id, hookId)).limit(1)
    : [];
  const given = createHash('sha256').update(token).digest();
  const stored = row && /^[0-9a-f]{64}$/.test(row.token_hash) ? Buffer.from(row.token_hash, 'hex') : DUMMY_HASH;
  const matches = timingSafeEqual(stored, given);
  return row && matches && !row.revoked_at ? row : null;
}

export type HookPostAnswer =
  | { status: 200 }
  | { status: 400 | 404 | 410 | 413; error: string; code: string };

export const HOOK_NOT_FOUND = { status: 404, error: 'Hook not found', code: 'HOOK_NOT_FOUND' } as const;
const CHANNEL_ARCHIVED = { status: 410, error: 'This channel is archived', code: 'CHANNEL_ARCHIVED' } as const;
const NO_TEXT = { status: 400, error: 'No text to post', code: 'NO_TEXT' } as const;

/** The hook's channel as a post sees it: gone (or not a channel) is the same
 * 404 as a wrong token; archived is 410, which only a real token reaches. */
export async function hookChannelState(hook: Pick<ChannelHookRow, 'org_id' | 'space_id'>): Promise<HookPostAnswer | null> {
  const [space] = await db.select({ is_archived: spaces.is_archived }).from(spaces)
    .where(and(eq(spaces.id, hook.space_id), eq(spaces.org_id, hook.org_id), inArray(spaces.type, [...HOOK_SPACE_TYPES])))
    .limit(1);
  if (!space) return HOOK_NOT_FOUND;
  if (space.is_archived) return CHANNEL_ARCHIVED;
  return null;
}

/** Converts and stores one post. The channel row is locked FOR UPDATE
 * first, as the messages insert trigger locks it anyway (two posts holding it
 * FOR SHARE and both asking for more would deadlock), then the hook row FOR
 * SHARE: the same parent-then-child order a channel delete uses. A revoke or
 * archive that commits first refuses the post; one that comes later waits. */
export async function postToChannelHook(hook: ChannelHookRow, payload: unknown): Promise<HookPostAnswer> {
  const content = slackPayloadToMarkdown(payload);
  if (content === null) return NO_TEXT;
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) return { status: 413, ...MESSAGE_TOO_LONG_RESPONSE };

  const outcome = await db.transaction(async (tx) => {
    const channel = await tx.execute(sql`SELECT is_archived FROM spaces
      WHERE id = ${hook.space_id} AND org_id = ${hook.org_id} AND type IN ('public', 'private')
      FOR UPDATE`);
    const [space] = rowsOf<{ is_archived: boolean }>(channel);
    if (!space) return { answer: HOOK_NOT_FOUND } as const;
    const live = await tx.execute(sql`SELECT id FROM channel_hooks
      WHERE id = ${hook.id} AND org_id = ${hook.org_id} AND space_id = ${hook.space_id} AND revoked_at IS NULL
      FOR SHARE`);
    if (rowsOf(live).length === 0) return { answer: HOOK_NOT_FOUND } as const;
    if (space.is_archived) return { answer: CHANNEL_ARCHIVED } as const;
    const [row] = await tx.insert(messages).values({
      org_id: hook.org_id,
      space_id: hook.space_id,
      user_id: hook.sender_user_id,
      content,
      metadata: { channel_hook: { hook_id: hook.id, name: hook.name } },
    }).returning();
    return { answer: { status: 200 } as const, row: row! };
  });
  if (!('row' in outcome) || !outcome.row) return outcome.answer;

  // At most once a minute, and outside the post's transaction.
  await db.execute(sql`UPDATE channel_hooks SET last_used_at = now()
    WHERE id = ${hook.id} AND org_id = ${hook.org_id}
      AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`);

  // Best-effort live delivery; Socket.io may not be running (tests, workers).
  try {
    const { getIO } = await import('../socket.js');
    const io = getIO();
    if (io) {
      await emitCurrentMessageToSpaceViewers(io, hook.space_id, 'message:new', {
        ...outcome.row,
        user_name: hook.name,
        user_avatar: null,
        user_kind: 'system',
        reactions: [],
        reply_count: 0,
        latest_reply_at: null,
      });
    }
  } catch {
    // The message is stored; viewers see it on their next load.
  }
  return outcome.answer;
}

function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows?: T[] }).rows ?? []) as T[];
}

export { CHANNEL_NOT_FOUND };
