import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
/**
 * The one decision of whether a human chat post wakes Defty, shared by the web
 * route (`POST /api/messages/:spaceId`) and the human MCP tools
 * (`message_post`, `send_message`). Both must wake Defty under exactly the same
 * conditions and through the same deduplicated `agent-reply` job.
 *
 * Lifecycle for a caller that inserts one message:
 *   1. `planDeftyWake` before the insert transaction (reads only).
 *   2. `enqueueDeftyWake(tx, …)` inside the insert transaction, so the wake
 *      (explicit, or an implicit thread-follow) commits with the message.
 *   3. `finishDeftyWake` after commit: the visible "no reasoning provider" reply.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { agentEmployees, messages, orgMembers, orgs, spaceMembers, spaces, userGroupMembers, userGroups, users } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_EMAIL, ensureDeftyMembership } from './ensure-defty-membership.js';
import { BROADCAST_HANDLES, parseMentions } from './mentions.js';
import { hasCanonicalDeftyMention, removeLegacyMentionTokens } from './legacy-mention-tokens.js';
import {
  getOrgAIConfig,
  resolveHandleRouteProvider,
  resolveReasonProvider,
  type ModelRoute,
  type ResolvedReasonProvider,
} from './org-ai-config.js';
import {
  formatAmbiguousHandleRouteError,
  formatProviderUnavailableReply,
  normalizeWorkspaceHandleMentions,
} from './mention-handle-routing.js';
import { isHandleRouteAliasesEnabled } from './agent-rollout-flags.js';
import { enqueue, QUEUE_NAMES, type QueueExecutor } from './queues.js';
import {
  hasExplicitNonDeftyHandleMention,
  loadThreadFollowContext,
  resolveThreadRoutedHandle,
  shouldFollowThread,
} from './defty-thread-follow.js';
import { isPrivateDeftySpace } from './app-private-defty-message-guard.js';
import { isAgentSilentNotice } from './message-notice.js';
import { claimDeftyReplySlot } from './defty-reply-guard.js';
import { getIO } from '../socket.js';
import { normalizePlainAgentMentions } from './agent-mention-normalization.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';

export type AgentReplyJobData = {
  spaceId: string;
  messageId: string;
  parentId?: string;
  orgId: string;
  userId: string;
  orgName: string;
  content: string;
  followed?: true;
  routedHandle?: string;
  modelRouteOverride?: ModelRoute;
};

export type MatchedWorkspaceHandleRoute = {
  handle: string;
  route: ModelRoute;
};

function normalizeHandleRouteMap(routes: Record<string, ModelRoute> | undefined): Record<string, ModelRoute> {
  if (!routes) return {};
  const normalized: Record<string, ModelRoute> = {};
  for (const [key, value] of Object.entries(routes)) {
    const clean = key.trim().toLowerCase();
    if (clean && value) normalized[clean] = value;
  }
  return normalized;
}

/** One agent-reply job per trigger message. The dedupe key is derived from the
 * message id, so a retried or replayed enqueue is absorbed by the queue's
 * unique (org_id, dedupe_key) index instead of waking Defty twice. Pass the
 * message's transaction as `executor` so the job commits with the message. */
export function enqueueAgentReply(data: AgentReplyJobData, executor?: QueueExecutor): Promise<void> {
  return enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', data, {
    orgId: data.orgId,
    dedupeKey: `agent-reply:${data.messageId}`,
    ...(executor ? { executor } : {}),
  });
}

async function resolveGroupMentionUserIds(content: string, orgId: string): Promise<string[]> {
  const handles = Array.from(
    new Set(
      Array.from(content.matchAll(/(^|[\s(>])@([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9])\b/g))
        .map((match) => match[2]?.toLowerCase())
        .filter((handle): handle is string => !!handle && !BROADCAST_HANDLES.includes(handle)),
    ),
  );
  if (handles.length === 0) return [];

  const rows = await db
    .select({ user_id: userGroupMembers.user_id })
    .from(userGroups)
    .innerJoin(userGroupMembers, eq(userGroupMembers.group_id, userGroups.id))
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, userGroupMembers.user_id),
      eq(orgMembers.org_id, userGroups.org_id),
      eq(orgMembers.is_active, true),
    ))
    .where(and(
      eq(userGroups.org_id, orgId),
      inArray(userGroups.handle, handles),
    ));

  return Array.from(new Set(rows.map((row) => row.user_id)));
}

export type NormalizedChatContent =
  | { ok: true; content: string; matchedRoutes?: MatchedWorkspaceHandleRoute[] }
  | { ok: false; error: string; code: 'AMBIGUOUS_AGENT_MENTION' };

/**
 * Normalise a human's chat post before it is stored and before any wake
 * decision: plain `@defty` / `@deft` / `@agent` become a structured Defty
 * mention, and a plain `@token` that exactly and uniquely matches an active
 * agent employee's slug or one-token name becomes a structured mention of that
 * employee. Any other token stays plain text. Used by the web route and the
 * human MCP post tools.
 */
export async function normalizeChatMentions(orgId: string, content: string): Promise<NormalizedChatContent> {
  let normalizedContent = content;
  let matchedRoutes: MatchedWorkspaceHandleRoute[] = [];
  if (!hasCanonicalDeftyMention(normalizedContent)) {
    const hasLegacyAgent = /(^|[^\p{L}\p{M}\p{N}_-])@(defty|deft|agent)(?![\p{L}\p{M}\p{N}_-])/iu.test(normalizedContent);
    if (hasLegacyAgent) {
      const deftyUserId = await ensureDeftyMembership(orgId);
      normalizedContent = normalizedContent.replace(
        /(^|[^\p{L}\p{M}\p{N}_-])@(defty|deft|agent)(?![\p{L}\p{M}\p{N}_-])/giu,
        (_match, prefix) => `${prefix}<@${deftyUserId}|Defty>`,
      );
    }
  }

  const plainMentionScan = removeLegacyMentionTokens(normalizedContent);
  if (/(^|[^a-z0-9_])@[a-z0-9_-]/i.test(plainMentionScan)) {
    const agentIdentities = await db
      .select({
        userId: agentEmployees.user_id,
        name: agentEmployees.name,
        slug: agentEmployees.slug,
      })
      .from(agentEmployees)
      .innerJoin(users, eq(agentEmployees.user_id, users.id))
      .where(and(
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
      ));
    // Active human members of this org compete for the same token: a human
    // whose whole name is the token makes it ambiguous, so it stays plain.
    const humanNames = await db
      .select({ name: users.name })
      .from(orgMembers)
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        eq(users.kind, 'human'),
      ));
    const activeEmployees = agentIdentities.flatMap((agent) => agent.userId ? [{
      userId: agent.userId,
      name: agent.name,
      slug: agent.slug,
    }] : []);
    const competingHumanNames = humanNames.map((human) => human.name);
    const plainAgentMentions = normalizePlainAgentMentions(
      normalizedContent,
      activeEmployees,
      competingHumanNames,
    );
    normalizedContent = plainAgentMentions.content;

    // Optional admin-configured workspace handle routes (e.g. @claude, @chatgpt)
    // resolve via Defty only when the rollout flag is enabled, explicitly
    // configured, and collision-free. Unbound or disabled handles remain plain
    // text with zero silent substitution and never call ensureDeftyMembership.
    const remainingPlain = removeLegacyMentionTokens(normalizedContent);
    if (isHandleRouteAliasesEnabled() && /(^|[^a-z0-9_])@[a-z0-9_-]/i.test(remainingPlain)) {
      const orgAiConfig = await getOrgAIConfig(orgId).catch(() => null);
      const handleRoutes = normalizeHandleRouteMap(orgAiConfig?.handle_routes);
      if (Object.keys(handleRoutes).length > 0) {
        const hasConfiguredToken = Object.keys(handleRoutes).some((key) =>
          new RegExp(`(^|[^a-z0-9_])@${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i').test(remainingPlain),
        );
        if (hasConfiguredToken) {
          const deftyUserId = await ensureDeftyMembership(orgId);
          const routed = normalizeWorkspaceHandleMentions({
            content: normalizedContent,
            workspaceHandleRoutes: handleRoutes,
            activeEmployees,
            humanNames: competingHumanNames,
            deftyUserId,
          });
          if (routed.matchedRoutes.length > 1) {
            return {
              ok: false,
              code: 'AMBIGUOUS_AGENT_MENTION',
              error: formatAmbiguousHandleRouteError(routed.matchedRoutes.map((entry) => entry.handle)),
            };
          }
          normalizedContent = routed.content;
          matchedRoutes = routed.matchedRoutes;
        }
      }
    }
  }
  return {
    ok: true,
    content: normalizedContent,
    ...(matchedRoutes.length > 0 ? { matchedRoutes } : {}),
  };
}

/**
 * Detects an explicitly configured, collision-free workspace handle route
 * directly from plain message text when `planDeftyWake` is invoked without
 * prior `normalizeChatMentions` rewriting.
 */
async function detectWorkspaceHandleRouteInContent(
  orgId: string,
  content: string,
): Promise<MatchedWorkspaceHandleRoute | null> {
  if (!isHandleRouteAliasesEnabled()) return null;
  const plainMentionScan = removeLegacyMentionTokens(content);
  if (!/(^|[^a-z0-9_])@[a-z0-9_-]/i.test(plainMentionScan)) return null;
  const orgAiConfig = await getOrgAIConfig(orgId).catch(() => null);
  const handleRoutes = normalizeHandleRouteMap(orgAiConfig?.handle_routes);
  if (Object.keys(handleRoutes).length === 0) return null;
  const hasConfiguredToken = Object.keys(handleRoutes).some((key) =>
    new RegExp(`(^|[^a-z0-9_])@${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i').test(plainMentionScan),
  );
  if (!hasConfiguredToken) return null;

  const [agentIdentities, humanNames] = await Promise.all([
    db
      .select({
        userId: agentEmployees.user_id,
        name: agentEmployees.name,
        slug: agentEmployees.slug,
      })
      .from(agentEmployees)
      .innerJoin(users, eq(agentEmployees.user_id, users.id))
      .where(and(
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
      )),
    db
      .select({ name: users.name })
      .from(orgMembers)
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        eq(users.kind, 'human'),
      )),
  ]);
  const activeEmployees = agentIdentities.flatMap((agent) => agent.userId ? [{
    userId: agent.userId,
    name: agent.name,
    slug: agent.slug,
  }] : []);
  const competingHumanNames = humanNames.map((human) => human.name);
  const deftyUserId = await ensureDeftyMembership(orgId);
  const routed = normalizeWorkspaceHandleMentions({
    content,
    workspaceHandleRoutes: handleRoutes,
    activeEmployees,
    humanNames: competingHumanNames,
    deftyUserId,
  });
  if (routed.matchedRoutes.length !== 1) return null;
  return routed.matchedRoutes[0] ?? null;
}

/** Direct `<@id|Name>` mentions plus active members of mentioned `@group` handles. */
export async function resolveMentionedUserIds(content: string, orgId: string): Promise<string[]> {
  const { userIds } = parseMentions(content);
  const groupUserIds = await resolveGroupMentionUserIds(content, orgId);
  return Array.from(new Set([...userIds, ...groupUserIds]));
}

/** Decide, before the message is inserted, whether this post explicitly wakes
 * Defty: a Defty mention (structured or legacy alias), or any post in a DM /
 * agent_conversation space Defty belongs to. Implicit thread-follow is decided
 * inside the insert transaction (enqueueDeftyWake). */
type ExplicitDeftyWakeSource = 'mention' | 'dm' | null;

/** Step-1 wake test: explicit Defty mention or Defty DM/agent_conversation membership. */
async function resolveExplicitDeftyWakeSource(params: {
  orgId: string;
  userId: string;
  spaceId: string;
  content: string;
  mentionedUserIds: string[];
}): Promise<ExplicitDeftyWakeSource> {
  if (params.mentionedUserIds.length > 0) {
    const deftyMatch = await db
      .select({ id: users.id })
      .from(users)
      .where(and(
        inArray(users.id, params.mentionedUserIds),
        eq(users.email, DEFTY_EMAIL),
      ))
      .limit(1);
    if (deftyMatch.length > 0) return 'mention';
  }
  // Backwards-compat fallback: legacy `<@agent|Deft>` and freeform `@defty`/`@deft`/`@agent` still trigger Defty;
  // an email address or hyphenated custom handle (`@agent-sales`) does not.
  if (/(^|[^\p{L}\p{M}\p{N}_-])@(agent|defty|deft)(?![\p{L}\p{M}\p{N}_-])|<@agent\|Defty?>/iu.test(params.content)) return 'mention';
  const [spaceRow] = await db.select({ type: spaces.type })
    .from(spaces).where(and(eq(spaces.id, params.spaceId), eq(spaces.org_id, params.orgId))).limit(1);
  if (spaceRow && (spaceRow.type === 'dm' || spaceRow.type === 'agent_conversation')) {
    const deftyUserId = await ensureDeftyMembership(params.orgId);
    if (deftyUserId !== params.userId) {
      const [deftyMember] = await db.select({ user_id: spaceMembers.user_id })
        .from(spaceMembers)
        .where(and(eq(spaceMembers.space_id, params.spaceId), eq(spaceMembers.user_id, deftyUserId)))
        .limit(1);
      if (deftyMember) return 'dm';
    }
  }
  return null;
}

export type DeftyWakeInput = {
  orgId: string;
  userId: string;
  spaceId: string;
  /** Content exactly as stored. */
  content: string;
  mentionedUserIds: string[];
  parentId?: string | null;
  /** A notice the post records (message-notice.ts): Defty never wakes for one. */
  notice?: string | null;
  /** Optional explicit workspace handle route override (e.g. from normalizeChatMentions). */
  routedHandle?: string;
  modelRouteOverride?: ModelRoute;
};

export type DeftyWakePlan = {
  explicit: boolean;
  /** Set when an unaddressed reply here may follow an engaged Defty thread. */
  followSpaceType: string | null;
  providerReason: ResolvedReasonProvider | null;
  providerReady: boolean;
  providerReasonMessage?: string;
  orgName: string;
  routedHandle?: string;
  modelRouteOverride?: ModelRoute;
};

async function resolveDeftyProvider(
  orgId: string,
  matchedRoute?: MatchedWorkspaceHandleRoute | null,
) {
  if (matchedRoute) {
    const resolved = await resolveHandleRouteProvider(orgId, matchedRoute.handle, matchedRoute.route);
    const providerReady = resolved.ready;
    let orgName = 'Unknown';
    if (providerReady) {
      const [org] = await db.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
      orgName = org?.name ?? 'Unknown';
    }
    return {
      providerReason: resolved,
      providerReady,
      providerReasonMessage: resolved.reason,
      orgName,
      routedHandle: matchedRoute.handle,
      modelRouteOverride: matchedRoute.route,
    };
  }
  const providerReason = await resolveReasonProvider(orgId);
  const providerReady = Boolean(providerReason.apiKey)
    || (providerReason.provider === 'ollama' && Boolean(providerReason.baseUrl?.trim()));
  let orgName = 'Unknown';
  if (providerReady) {
    const [org] = await db.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    orgName = org?.name ?? 'Unknown';
  }
  return { providerReason, providerReady, orgName };
}

async function resolveThreadRoutedWakePlan(
  input: DeftyWakeInput,
  handleAliasesEnabled: boolean,
  base: { explicit: boolean; followSpaceType: string | null },
  none: DeftyWakePlan,
): Promise<DeftyWakePlan | 'no_thread_route'> {
  if (!input.parentId) return 'no_thread_route';
  let threadRoutedHandle: string | null = null;
  try {
    threadRoutedHandle = await resolveThreadRoutedHandle(input.orgId, input.spaceId, input.parentId);
  } catch {
    return none;
  }
  if (!threadRoutedHandle) return 'no_thread_route';

  if (!handleAliasesEnabled) {
    const defaultProvider = await resolveReasonProvider(input.orgId);
    return {
      ...none,
      explicit: base.explicit,
      followSpaceType: base.followSpaceType,
      providerReason: defaultProvider,
      providerReady: false,
      routedHandle: threadRoutedHandle,
      providerReasonMessage: `Workspace handle routes are currently disabled, so I did not continue this @${threadRoutedHandle} thread by switching to the workspace default model. Mention @defty if you want the workspace default model.`,
    };
  }

  const orgAiConfig = await getOrgAIConfig(input.orgId).catch(() => null);
  const handleRoutes = normalizeHandleRouteMap(orgAiConfig?.handle_routes);
  const route = handleRoutes[threadRoutedHandle];
  if (!route) {
    const defaultProvider = await resolveReasonProvider(input.orgId);
    return {
      ...none,
      explicit: base.explicit,
      followSpaceType: base.followSpaceType,
      providerReason: defaultProvider,
      providerReady: false,
      routedHandle: threadRoutedHandle,
      providerReasonMessage: `The @${threadRoutedHandle} route is no longer configured in this workspace, so I did not switch to the workspace default model automatically. Mention @defty explicitly if you want the workspace default model.`,
    };
  }

  return {
    ...none,
    explicit: base.explicit,
    followSpaceType: base.followSpaceType,
    ...(await resolveDeftyProvider(input.orgId, { handle: threadRoutedHandle, route })),
  };
}

/**
 * Step 1, before the insert. Defty dispatch is gated on the org having a usable
 * reasoning provider — not specifically Anthropic; the key usually lives in org
 * config, not env. A sealed private-Defty space never wakes the chat Defty
 * (the web route refuses to post there at all).
 */
export async function planDeftyWake(input: DeftyWakeInput): Promise<DeftyWakePlan> {
  const none: DeftyWakePlan = { explicit: false, followSpaceType: null, providerReason: null, providerReady: false, orgName: 'Unknown' };
  // A notice (`/note`'s card) records what someone did; it asks Defty nothing, in a DM, by mention or in a thread.
  if (isAgentSilentNotice(input.notice)) return none;
  if (await isPrivateDeftySpace(input.orgId, input.spaceId)) return none;

  const handleAliasesEnabled = isHandleRouteAliasesEnabled();
  const matchedRoute: MatchedWorkspaceHandleRoute | null = !handleAliasesEnabled
    ? null
    : input.routedHandle && input.modelRouteOverride
      ? { handle: input.routedHandle.trim().toLowerCase(), route: input.modelRouteOverride }
      : await detectWorkspaceHandleRouteInContent(input.orgId, input.content);

  const explicitSource: ExplicitDeftyWakeSource = matchedRoute
    ? 'mention'
    : await resolveExplicitDeftyWakeSource(input);
  const explicit = explicitSource !== null;
  if (!explicit) {
    if (!input.parentId) return none;
    // A message explicitly addressing another @handle (such as @claude or @chatgpt
    // when handle aliases are disabled or unbound) must never wake Defty through
    // implicit thread follow-up.
    if (hasExplicitNonDeftyHandleMention(input.content)) return none;
    const [spaceRow] = await db.select({ type: spaces.type })
      .from(spaces).where(and(eq(spaces.id, input.spaceId), eq(spaces.org_id, input.orgId))).limit(1);
    const followable = spaceRow && (spaceRow.type === 'public' || spaceRow.type === 'private' || spaceRow.type === 'group_dm');
    if (!followable) return none;
    // Resolved now, outside the message transaction: step 2 must not take a
    // second pooled connection while the transaction holds one (four
    // concurrent follow-ups would otherwise exhaust the ordinary pool).
    const threadPlan = await resolveThreadRoutedWakePlan(
      input,
      handleAliasesEnabled,
      { explicit: false, followSpaceType: spaceRow.type },
      none,
    );
    if (threadPlan !== 'no_thread_route') return threadPlan;

    return { ...none, followSpaceType: spaceRow.type, ...(await resolveDeftyProvider(input.orgId)) };
  }

  // Untagged threaded replies in a Defty DM / agent_conversation must preserve
  // the thread's routed workspace handle (and fail closed if that route was
  // removed or disabled) instead of silently switching to the default provider.
  if (!matchedRoute && explicitSource === 'dm' && input.parentId) {
    const dmThreadPlan = await resolveThreadRoutedWakePlan(
      input,
      handleAliasesEnabled,
      { explicit: true, followSpaceType: null },
      none,
    );
    if (dmThreadPlan !== 'no_thread_route') return dmThreadPlan;
  }

  return { explicit, followSpaceType: null, ...(await resolveDeftyProvider(input.orgId, matchedRoute)) };
}

type WakeTransaction = CoreDatabaseTransaction;

/** What step 2 decided; step 3 needs it for the no-provider reply. */
export type DeftyWakeOutcome = {
  woke: boolean;
  providerReason: ResolvedReasonProvider | null;
  providerReady: boolean;
  providerReasonMessage?: string;
  routedHandle?: string;
  modelRouteOverride?: ModelRoute;
};

/**
 * Step 2, inside the insert transaction. Every read here goes through `tx`
 * (or its savepoint): no global `db` or other pool while the transaction is
 * open; anything that needs one is resolved in step 1.
 *
 * An explicit wake's job joins the transaction: a failed job insert fails it,
 * so the caller never reports success for a message Defty was asked to answer
 * but will never see.
 *
 * An implicit thread-follow is decided here too, reading through the
 * transaction (which sees its own trigger row), and its job joins the same
 * commit, so a crash after commit cannot lose the wake. It runs in a savepoint:
 * the user did not address Defty, so a follow failure is logged and the human
 * message still commits. Both paths share the per-message dedupe key, so a
 * message is never enqueued twice.
 */
export async function enqueueDeftyWake(
  tx: WakeTransaction,
  plan: DeftyWakePlan,
  input: DeftyWakeInput & { messageId: string },
): Promise<DeftyWakeOutcome> {
  if (plan.explicit) {
    if (plan.providerReady) {
      await enqueueAgentReply({
        spaceId: input.spaceId,
        messageId: input.messageId,
        ...(input.parentId ? { parentId: input.parentId } : {}),
        orgId: input.orgId,
        userId: input.userId,
        orgName: plan.orgName,
        content: input.content,
        ...(plan.routedHandle ? { routedHandle: plan.routedHandle } : {}),
        ...(plan.modelRouteOverride ? { modelRouteOverride: plan.modelRouteOverride } : {}),
      }, tx);
    }
    return {
      woke: true,
      providerReason: plan.providerReason,
      providerReady: plan.providerReady,
      ...(plan.providerReasonMessage ? { providerReasonMessage: plan.providerReasonMessage } : {}),
      ...(plan.routedHandle ? { routedHandle: plan.routedHandle } : {}),
      ...(plan.modelRouteOverride ? { modelRouteOverride: plan.modelRouteOverride } : {}),
    };
  }
  const none: DeftyWakeOutcome = { woke: false, providerReason: null, providerReady: false };
  const parentId = input.parentId;
  const spaceType = plan.followSpaceType;
  if (!parentId || !spaceType) return none;
  try {
    return await tx.transaction(async (savepoint) => {
      const humanMentions = input.mentionedUserIds.length > 0
        ? await savepoint.select({ id: users.id }).from(users)
          .where(and(inArray(users.id, input.mentionedUserIds), eq(users.kind, 'human'))).limit(1)
        : [];
      const followed = await shouldFollowThread({
        orgId: input.orgId, spaceId: input.spaceId, triggerMessageId: input.messageId,
        spaceType, parentId,
        authorId: input.userId, content: input.content, mentionsHuman: humanMentions.length > 0, notice: input.notice ?? null,
      }, {
        loadContext: (value) => loadThreadFollowContext(value, savepoint),
      });
      if (!followed) return none;
      if (plan.providerReady) {
        await enqueueAgentReply({
          spaceId: input.spaceId,
          messageId: input.messageId,
          parentId,
          orgId: input.orgId,
          userId: input.userId,
          orgName: plan.orgName,
          content: input.content,
          followed: true,
          ...(plan.routedHandle ? { routedHandle: plan.routedHandle } : {}),
          ...(plan.modelRouteOverride ? { modelRouteOverride: plan.modelRouteOverride } : {}),
        }, savepoint);
      }
      return {
        woke: true,
        providerReason: plan.providerReason,
        providerReady: plan.providerReady,
        ...(plan.providerReasonMessage ? { providerReasonMessage: plan.providerReasonMessage } : {}),
        ...(plan.routedHandle ? { routedHandle: plan.routedHandle } : {}),
        ...(plan.modelRouteOverride ? { modelRouteOverride: plan.modelRouteOverride } : {}),
      };
    });
  } catch (err) {
    console.error('Failed to enqueue agent reply (thread follow):');
    return none;
  }
}

/** Step 3, after commit: the visible reply when Defty was woken but no
 * reasoning provider is usable. Never throws. */
export async function finishDeftyWake(
  outcome: DeftyWakeOutcome | null,
  input: DeftyWakeInput & { messageId: string },
): Promise<void> {
  if (!outcome?.woke || outcome.providerReady || !outcome.providerReason) return;
  await postProviderUnavailableReply(
    outcome.providerReason,
    input,
    outcome.routedHandle,
    outcome.providerReasonMessage,
  ).catch(() => {
    console.error('Failed to post Defty provider-unavailable reply:');
  });
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

export function formatRoutedHandleUnavailableReply(params: {
  role: string | null | undefined;
  handle: string;
  provider: string;
  model?: string | null;
  reason?: string | null;
}): string {
  if (params.reason && /no longer configured|currently disabled/i.test(params.reason)) {
    return `I cannot continue as @${params.handle}. ${params.reason}`;
  }
  const isAdmin = params.role === 'owner' || params.role === 'admin';
  const providerLabel = PROVIDER_DISPLAY_NAMES[params.provider] ?? params.provider;
  const missingCredential = params.provider === 'ollama' ? 'Ollama endpoint' : `${providerLabel} API key`;
  const detail = params.reason && /hosted Deft|custom address/i.test(params.reason)
    ? params.reason
    : `The @${params.handle} route targets ${providerLabel}${params.model ? ` (${params.model})` : ''}, but no usable ${missingCredential} is configured.`;
  if (isAdmin) {
    return [
      `I cannot answer as @${params.handle} yet.`,
      detail,
      `Configure ${providerLabel} in Settings -> AI, or use Deft from your own AI app via Settings -> Personal AI connections.`,
    ].join(' ');
  }
  return [
    `I cannot answer as @${params.handle} yet.`,
    detail,
    `Ask a workspace admin to configure ${providerLabel} in Settings -> AI, or connect your own AI app via Settings -> Personal AI connections.`,
  ].join(' ');
}

async function postProviderUnavailableReply(
  providerReason: ResolvedReasonProvider,
  input: DeftyWakeInput & { messageId: string },
  routedHandle?: string,
  providerReasonMessage?: string,
): Promise<void> {
  const [spaceRow] = await db.select({ type: spaces.type })
    .from(spaces)
    .where(eq(spaces.id, input.spaceId))
    .limit(1);
  const [senderMembership] = await db.select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, input.orgId),
      eq(orgMembers.user_id, input.userId),
      eq(orgMembers.is_active, true),
    ))
    .limit(1);
  const isDmLike = spaceRow?.type === 'dm' || spaceRow?.type === 'group_dm' || spaceRow?.type === 'agent_conversation';
  const replyParentId = isDmLike ? (input.parentId ?? null) : (input.parentId || input.messageId);
  const deftyUserId = await ensureDeftyMembership(input.orgId);
  const content = routedHandle
    ? formatRoutedHandleUnavailableReply({
      role: senderMembership?.role ?? null,
      handle: routedHandle,
      provider: providerReason.provider,
      model: providerReason.model,
      reason: providerReasonMessage,
    })
    : formatProviderUnavailableReply({
      role: senderMembership?.role ?? null,
      provider: providerReason.provider,
      model: providerReason.model,
    });
  const [agentMessage] = await db.insert(messages).values({
    org_id: input.orgId,
    space_id: input.spaceId,
    user_id: deftyUserId,
    content,
    parent_id: replyParentId,
    metadata: {
      is_agent_reply: true,
      kind: 'defty_provider_unavailable',
      provider: providerReason.provider,
      model: providerReason.model,
      ...(routedHandle ? {
        routed_handle: routedHandle,
        ...(providerReasonMessage && /no longer configured|currently disabled/i.test(providerReasonMessage)
          ? {}
          : { routed_model: `Defty · ${providerReason.model}` }),
      } : {}),
    } as never,
  }).returning();

  const io = getIO();
  if (io && agentMessage) {
    await emitCurrentMessageToSpaceViewers(io, input.spaceId, 'message:new', {
      ...agentMessage,
      user_name: 'Defty',
      user_avatar: null,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
    });
  }
}

/**
 * Called when an `agent-reply` job has failed for good (its queue attempts are
 * exhausted, or it was failed as terminal). Posts one plain reply so the
 * requester is not left with a stopped working indicator. It goes through the
 * same one-reply guard as the handler, so a reply that already committed for
 * the trigger is never followed by a second one. The requester must still be
 * an active member of the (unarchived) space and the trigger must still exist,
 * as for the handler itself.
 */
export async function postDeftyReplyFailureNotice(jobData: unknown): Promise<void> {
  if (!jobData || typeof jobData !== 'object') return;
  const data = jobData as Record<string, unknown>;
  const { orgId, spaceId, messageId, userId } = data;
  const parentId = typeof data.parentId === 'string' ? data.parentId : undefined;
  if (typeof orgId !== 'string' || typeof spaceId !== 'string' || typeof messageId !== 'string' || typeof userId !== 'string') return;
  const [space] = await db.select({ type: spaces.type }).from(spaces)
    .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, userId)))
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, spaces.org_id), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId), eq(spaces.is_archived, false)))
    .limit(1);
  if (!space) return;
  const [trigger] = await db.select({ created_at: messages.created_at }).from(messages).where(and(
    eq(messages.id, messageId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId),
    eq(messages.user_id, userId), eq(messages.is_deleted, false),
  )).limit(1);
  if (!trigger) return;
  const agentUserId = await ensureDeftyMembership(orgId);
  const isDmLike = space.type === 'dm' || space.type === 'group_dm' || space.type === 'agent_conversation';
  const parent = isDmLike ? (parentId ?? null) : (parentId || messageId);
  const replyTrigger = { orgId, spaceId, agentUserId, triggerMessageId: messageId, triggerCreatedAt: trigger.created_at };
  const posted = await db.transaction(async (tx) => {
    if (await claimDeftyReplySlot(tx, replyTrigger)) return null;
    const [row] = await tx.insert(messages).values({
      org_id: orgId,
      space_id: spaceId,
      user_id: agentUserId,
      content: 'I could not finish this reply. Please try again.',
      parent_id: parent,
      metadata: { is_agent_reply: true, reply_to_message_id: messageId, kind: 'defty_reply_failed' } as never,
    }).returning();
    return row ?? null;
  });
  const io = getIO();
  if (io && posted) {
    await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', {
      ...posted, user_name: 'Defty', user_avatar: null, reactions: [], reply_count: 0, latest_reply_at: null,
    });
  }
}
