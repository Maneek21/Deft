import type { ModelRoute } from '@deft/shared';
import type { AgentMentionIdentity } from './agent-mention-normalization.js';
import { isHandleRouteAliasesEnabled } from './agent-rollout-flags.js';
import { BROADCAST_HANDLES } from './mentions.js';

const HANDLE_TOKEN = /^[a-z0-9_-]+$/;
const DEFTY_ALIASES = new Set(['defty', 'deft', 'agent']);

export type HandleDestination =
  | {
      kind: 'defty';
      handle: string;
      userId: string;
      ready: boolean;
      label: string;
    }
  | {
      kind: 'employee';
      handle: string;
      employee: AgentMentionIdentity;
      label: string;
    }
  | {
      kind: 'workspace_route';
      handle: string;
      userId: string;
      route: ModelRoute;
      routedVia: 'defty';
      label: string;
    }
  | {
      kind: 'ambiguous';
      handle: string;
      candidates: Array<{ kind: 'human' | 'employee' | 'defty' | 'workspace_route'; label: string }>;
    }
  | {
      kind: 'unbound';
      handle: string;
      guidance: string;
    };

function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function aliasesForEmployee(agent: AgentMentionIdentity): string[] {
  const candidates = [agent.slug, agent.name, ...(agent.handleAliases ?? [])];
  return Array.from(
    new Set(
      candidates
        .map((v) => v.trim().toLowerCase())
        .filter((v) => HANDLE_TOKEN.test(v) && !BROADCAST_HANDLES.includes(v)),
    ),
  );
}

/**
 * Deterministic, collision-safe resolution for everyday `@handle` mentions
 * (`@defty`, `@claude`, `@chatgpt`, or any shared employee / workspace route).
 *
 * Precedence & honesty invariants:
 * 1. Never commandeer an existing human member's name: if a human shares the
 *    handle with an agent or workspace route, return `ambiguous` so the sender
 *    explicitly chooses a recipient.
 * 2. Never silently substitute an unconfigured provider: if `@claude` or
 *    `@chatgpt` is neither a connected employee nor an explicitly enabled
 *    workspace route, return `unbound` with honest setup guidance.
 * 3. Active connected employees always take precedence over workspace model
 *    routes for the same handle; a workspace route clearly identifies itself as
 *    `Defty · <model>` and never implies access to external ChatGPT/Claude
 *    personal accounts, plans, or history.
 */
export function resolveMentionHandleDestination(params: {
  handle: string;
  activeEmployees: AgentMentionIdentity[];
  humanNames: string[];
  workspaceHandleRoutes?: Record<string, ModelRoute>;
  deftyUserId: string;
  deftyProviderReady: boolean;
}): HandleDestination {
  const handle = normalizeHandle(params.handle);
  if (!handle || !HANDLE_TOKEN.test(handle) || BROADCAST_HANDLES.includes(handle)) {
    return {
      kind: 'unbound',
      handle,
      guidance: 'That handle is not bound to an agent in this workspace.',
    };
  }

  const matchingHumans = params.humanNames
    .filter((name) => name.trim().toLowerCase() === handle)
    .map((name) => ({ kind: 'human' as const, label: name.trim() }));

  const matchingEmployees = params.activeEmployees.filter((emp) =>
    aliasesForEmployee(emp).includes(handle),
  );

  const explicitRoute = isHandleRouteAliasesEnabled()
    ? params.workspaceHandleRoutes?.[handle]
    : undefined;
  const isDeftyAlias = DEFTY_ALIASES.has(handle);

  // Build candidate list for ambiguity detection.
  const candidates: Array<{ kind: 'human' | 'employee' | 'defty' | 'workspace_route'; label: string }> = [
    ...matchingHumans,
    ...matchingEmployees.map((emp) => ({ kind: 'employee' as const, label: emp.name })),
  ];
  if (isDeftyAlias && matchingEmployees.length === 0) {
    candidates.push({ kind: 'defty', label: 'Defty' });
  }
  if (!isDeftyAlias && matchingEmployees.length === 0 && explicitRoute) {
    candidates.push({ kind: 'workspace_route', label: `Defty · ${explicitRoute.model}` });
  }

  if (candidates.length > 1) {
    return { kind: 'ambiguous', handle, candidates };
  }

  // Only a human matched (no agent or route): do not hijack.
  if (matchingHumans.length === 1 && matchingEmployees.length === 0 && !isDeftyAlias && !explicitRoute) {
    return {
      kind: 'unbound',
      handle,
      guidance: `@${handle} matches a workspace member, not an agent.`,
    };
  }

  if (matchingEmployees.length === 1) {
    const employee = matchingEmployees[0]!;
    return {
      kind: 'employee',
      handle,
      employee,
      label: employee.name,
    };
  }

  if (isDeftyAlias) {
    return {
      kind: 'defty',
      handle,
      userId: params.deftyUserId,
      ready: params.deftyProviderReady,
      label: 'Defty',
    };
  }

  if (explicitRoute) {
    return {
      kind: 'workspace_route',
      handle,
      userId: params.deftyUserId,
      route: explicitRoute,
      routedVia: 'defty',
      label: `Defty · ${explicitRoute.model}`,
    };
  }

  return {
    kind: 'unbound',
    handle,
    guidance: `@${handle} is not set up to answer inside Deft. Use Deft from your own app via Settings -> Personal AI connections (MCP), or ask a workspace admin to configure a workspace route or connect a shared agent.`,
  };
}

/**
 * Rewrite plain `@handle` tokens that match explicitly admin-configured
 * workspace handle routes (`orgs.ai_config.handle_routes`) into a Defty mention,
 * skipping any handle owned by a human member or an active agent employee.
 * Unbound handles stay plain text (zero silent substitution).
 */
export function normalizeWorkspaceHandleMentions(params: {
  content: string;
  workspaceHandleRoutes: Record<string, ModelRoute> | undefined;
  activeEmployees: AgentMentionIdentity[];
  humanNames: string[];
  deftyUserId: string;
}): { content: string; matchedRoutes: Array<{ handle: string; route: ModelRoute }> } {
  if (!isHandleRouteAliasesEnabled()) {
    return { content: params.content, matchedRoutes: [] };
  }
  const routes = params.workspaceHandleRoutes;
  if (!routes || Object.keys(routes).length === 0) {
    return { content: params.content, matchedRoutes: [] };
  }

  const matchedRoutes: Array<{ handle: string; route: ModelRoute }> = [];
  const seen = new Set<string>();
  const normalized = params.content.replace(/(?<![a-z0-9_])@([a-z0-9_-]+)/gi, (match, rawToken: string) => {
    const token = rawToken.toLowerCase();
    if (!routes[token]) return match;
    const resolution = resolveMentionHandleDestination({
      handle: token,
      activeEmployees: params.activeEmployees,
      humanNames: params.humanNames,
      workspaceHandleRoutes: routes,
      deftyUserId: params.deftyUserId,
      deftyProviderReady: true,
    });
    if (resolution.kind !== 'workspace_route') return match;
    if (!seen.has(token)) {
      seen.add(token);
      matchedRoutes.push({ handle: token, route: resolution.route });
    }
    return `<@${params.deftyUserId}|Defty>`;
  });

  return {
    content: matchedRoutes.length > 1 ? params.content : normalized,
    matchedRoutes,
  };
}

/**
 * Formats an explicit disambiguation error when a single chat message addresses
 * multiple distinct workspace AI handles (e.g. `@claude` and `@chatgpt`).
 */
export function formatAmbiguousHandleRouteError(handles: readonly string[]): string {
  const formatted = Array.from(
    new Set(handles.map((handle) => handle.trim().replace(/^@+/, '').toLowerCase()).filter(Boolean)),
  )
    .map((handle) => `@${handle}`)
    .join(', ');
  return `This message mentions multiple workspace AI handles (${formatted}). Mention one handle per message so Deft routes it to the model you intend.`;
}

/**
 * Role-aware zero-setup guidance when `@defty` is mentioned in a workspace
 * without a usable reasoning provider. Never dead-ends a member: admins get
 * direct Settings -> AI setup guidance, and everyone gets the self-serve
 * Personal MCP option (which needs no workspace AI key).
 */
export function formatProviderUnavailableReply(params: {
  role: string | null | undefined;
  provider: string;
  model?: string | null;
}): string {
  const isAdmin = params.role === 'owner' || params.role === 'admin';
  const missingCredential = params.provider === 'ollama' ? 'Ollama endpoint' : 'API key';
  if (isAdmin) {
    return [
      `I need a usable reasoning model before I can answer here.`,
      `The workspace Defty route currently targets ${params.provider}, but no usable ${missingCredential} is configured.`,
      `Configure a workspace provider in Settings -> AI, or use Deft directly from your own AI app (ChatGPT, Claude Desktop, Cursor, Grok Build, or T3 Code) via Settings -> Personal AI connections.`,
    ].join(' ');
  }
  return [
    `Defty is not configured to answer inside this workspace yet (${params.provider} has no usable ${missingCredential}).`,
    `Ask a workspace admin to set up a provider in Settings -> AI, or connect your own AI app (ChatGPT, Claude Desktop, Cursor, Grok Build, or T3 Code) right now in Settings -> Personal AI connections.`,
  ].join(' ');
}
