export type AgentMentionIdentity = {
  userId: string;
  name: string;
  slug: string;
  handleAliases?: string[];
  ownedBySender?: boolean;
  /** The sender connected it as their own Claude or Codex (lib/personal-agents.ts). */
  connectedAsOwn?: boolean;
  mayUse?: boolean;
  /** Handles this agent does not answer to for this sender. */
  withoutHandles?: readonly string[];
};
import { stripNativeMentionAtoms } from '@deft/shared';
import { HANDLE_TOKEN, replaceHandles } from './conversation-text.js';
import { BROADCAST_HANDLES, isLeadingSignLabel } from './mentions.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND, isDeftyAlias } from './defty-identity.js';
import { agentNameSkeleton } from './display-name.js';
import { PERSONAL_PROGRAMS } from './personal-agent-rule.js';

export type PlainAgentMentionResolution = {
  content: string;
  resolvedUserIds: string[];
  ambiguousAliases: string[];
};

const reservedHandles = new Set([
  ...BROADCAST_HANDLES, DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND, 'system',
].map(agentNameSkeleton));

/** Apply this at read time too. Older employees can have reserved names or slugs. */
export function isReservedAgentHandle(token: string) {
  const key = agentNameSkeleton(token);
  return reservedHandles.has(key) || isDeftyAlias(key);
}

/** A person may be addressed by first name even when their profile shows a full name. */
export function humanMentionNames(name: string): string[] {
  const full = name.trim();
  const first = full.split(/\s+/, 1)[0]!;
  return first === full ? [full] : [full, first];
}

/** The exact handles an agent answers to: its slug, and its display name
 * when the whole name is one token. */
export function aliasesForAgent(agent: AgentMentionIdentity) {
  return Array.from(new Set(
    [agent.slug, agent.name, ...(agent.handleAliases ?? [])]
      .map((value) => value.trim().toLowerCase())
      .filter((value) => HANDLE_TOKEN.test(value) && !isReservedAgentHandle(value) && !agent.withoutHandles?.includes(value)),
  ));
}

/** Keep a sole denied match identifiable for the sender's private access notice.
 * For a collision, only usable agents compete, and the sender's own take priority.
 * For @claude and @codex the one they connected as their own comes before a shared agent they own.
 * A program being offline never changes who owns a handle. */
export function preferredAgentMatches(handle: string, matches: AgentMentionIdentity[]): AgentMentionIdentity[] {
  if (matches.length <= 1) return matches;
  const allowed = matches.filter((agent) => agent.mayUse !== false);
  const own = allowed.filter((agent) => agent.ownedBySender);
  const connected = PERSONAL_PROGRAMS.some((program) => program === handle) ? own.filter((agent) => agent.connectedAsOwn) : [];
  return connected.length ? connected : own.length ? own : allowed;
}

function splitNativeMentionSegments(content: string): string[] {
  const starts = /<span\b|\[\[deft:(?:person|task|wiki_page):/gi;
  const kinds = /data-deft-ref-kind/gi;
  const closes = /<\/span>/gi;
  const segments: string[] = [];
  let cursor = 0;
  let bracket = -1;
  let kind = -1;
  let close = -1;
  let tokenBracket = -1;
  // Candidate offsets only advance, so delimiter searches can reuse the next
  // match even when an incomplete atom leaves more candidates in the segment.
  for (let match = starts.exec(content); match; match = starts.exec(content)) {
    const start = starts.lastIndex;
    let end: number;
    if (match[0][0] === '<') {
      if (bracket < start) {
        const next = content.indexOf('>', start);
        bracket = next === -1 ? content.length : next;
      }
      if (bracket === content.length) continue;
      if (kind < start) {
        kinds.lastIndex = start;
        kind = kinds.exec(content)?.index ?? content.length;
      }
      if (kind >= bracket) continue;
      if (close <= bracket) {
        closes.lastIndex = bracket + 1;
        close = closes.exec(content)?.index ?? content.length;
      }
      if (close === content.length) continue;
      end = close + '</span>'.length;
    } else {
      if (tokenBracket < start) {
        const next = content.indexOf(']', start);
        tokenBracket = next === -1 ? content.length : next;
      }
      if (tokenBracket === start || !content.startsWith(']]', tokenBracket)) continue;
      end = tokenBracket + 2;
    }
    segments.push(content.slice(cursor, match.index), content.slice(match.index, end));
    starts.lastIndex = end;
    cursor = end;
  }
  segments.push(content.slice(cursor));
  return segments;
}

/**
 * Turn exact, unambiguous plain-text agent handles into the canonical mention
 * marker used by chat. A token resolves only when, case-insensitively, it
 * matches one preferred agent and no human competes for the token.
 * Native identity atoms are left as-is.
 */
export function normalizePlainAgentMentions(
  content: string,
  agents: AgentMentionIdentity[],
  competingTokens: string[] = [],
): PlainAgentMentionResolution {
  const ownersByAlias = new Map<string, Map<string, AgentMentionIdentity>>();
  for (const agent of agents) {
    for (const alias of aliasesForAgent(agent)) {
      const owners = ownersByAlias.get(alias) ?? new Map<string, AgentMentionIdentity>();
      owners.set(agent.userId, agent);
      ownersByAlias.set(alias, owners);
    }
  }
  const competing = new Set(competingTokens.map((token) => token.trim().toLowerCase()));
  const selected = new Map<string, AgentMentionIdentity | null>();
  for (const [alias, owners] of ownersByAlias) {
    const matches = preferredAgentMatches(alias, [...owners.values()]);
    selected.set(alias, !competing.has(alias) && matches.length === 1 ? matches[0]! : null);
  }

  // Odd segments are native identity atoms and are never rewritten.
  const segments = splitNativeMentionSegments(content);
  const resolvedUserIds = new Set<string>();
  const ambiguousAliases = new Set<string>();
  const normalized = segments.map((segment, index) => {
    if (index % 2 === 1 || stripNativeMentionAtoms(segment) === '') return segment;
    return replaceHandles(segment, (match, token: string, offset: number) => {
      const agent = selected.get(token.toLowerCase());
      if (agent === undefined) return match;
      if (!agent) {
        ambiguousAliases.add(token.toLowerCase());
        return match;
      }
      resolvedUserIds.add(agent.userId);
      // Keep the exact handle as the label if the display name would look
      // like an empty marker. The recipient is already known here.
      const label = agent.name.startsWith('>') && !isLeadingSignLabel(agent.name, segment, offset + match.length)
        ? token : agent.name;
      return `<@${agent.userId}|${label}>`;
    });
  }).join('');

  return {
    content: normalized,
    resolvedUserIds: Array.from(resolvedUserIds),
    ambiguousAliases: Array.from(ambiguousAliases),
  };
}
