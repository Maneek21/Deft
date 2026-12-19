import type { AgentMentionIdentity } from './agent-mention-normalization.js';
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
      kind: 'ambiguous';
      handle: string;
      candidates: Array<{ kind: 'human' | 'employee' | 'defty'; label: string }>;
    }
  | {
      kind: 'unbound';
      handle: string;
      guidance: string;
    };

function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Sanitize an array of optional agent handle aliases (e.g. `['claude']`) into
 * normalized lowercase handle tokens, excluding broadcast handles and Defty's
 * reserved aliases.
 */
export function sanitizeHandleAliases(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = normalizeHandle(entry);
    if (!cleaned || !HANDLE_TOKEN.test(cleaned)) continue;
    if (BROADCAST_HANDLES.includes(cleaned) || DEFTY_ALIASES.has(cleaned)) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      aliases.push(cleaned);
    }
  }
  return aliases;
}

/**
 * Read optional `handle_aliases` persisted under `agent_employees.heartbeat_overrides`.
 */
export function readAgentHandleAliases(heartbeatOverrides: unknown): string[] {
  if (!heartbeatOverrides || typeof heartbeatOverrides !== 'object' || Array.isArray(heartbeatOverrides)) {
    return [];
  }
  return sanitizeHandleAliases((heartbeatOverrides as Record<string, unknown>).handle_aliases);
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
 * (`@defty`, or any active connected agent employee).
 *
 * Precedence & honesty invariants:
 * 1. Never commandeer an existing human member's name: if a human shares the
 *    handle with an agent, return `ambiguous` so the sender explicitly chooses
 *    a recipient.
 * 2. `@claude` and `@chatgpt` are never model routers for Defty: unless an
 *    active connected agent employee owns the handle, return `unbound` with
 *    honest guidance pointing to Personal AI connections (MCP) or connecting a
 *    Claude Code / Codex / bridge runtime as a Connected Agent.
 * 3. Only `@defty` (and legacy `@deft` / `@agent` aliases) resolves to Defty.
 */
export function resolveMentionHandleDestination(params: {
  handle: string;
  activeEmployees: AgentMentionIdentity[];
  humanNames: string[];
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

  const isDeftyAlias = DEFTY_ALIASES.has(handle);

  // Build candidate list for ambiguity detection.
  const candidates: Array<{ kind: 'human' | 'employee' | 'defty'; label: string }> = [
    ...matchingHumans,
    ...matchingEmployees.map((emp) => ({ kind: 'employee' as const, label: emp.name })),
  ];
  if (isDeftyAlias && matchingEmployees.length === 0) {
    candidates.push({ kind: 'defty', label: 'Defty' });
  }

  if (candidates.length > 1) {
    return { kind: 'ambiguous', handle, candidates };
  }

  // Only a human matched (no agent): do not hijack.
  if (matchingHumans.length === 1 && matchingEmployees.length === 0 && !isDeftyAlias) {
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

  const appLabel = handle === 'claude'
    ? 'Claude'
    : handle === 'chatgpt'
      ? 'ChatGPT'
      : 'Claude or ChatGPT';

  return {
    kind: 'unbound',
    handle,
    guidance: `@${handle} is not connected to answer inside Deft. Use Deft inside your ${appLabel} app via Settings -> Personal AI connections (MCP), or connect a Claude Code, Codex, or bridge runtime as a Connected Agent so it can reply here.`,
  };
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
