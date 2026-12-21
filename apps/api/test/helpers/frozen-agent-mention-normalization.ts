// Frozen reference from origin/master (6690aa1c384affc16d79bd8d2bb15c92ee82d46c).
// Refreshed from master: includes #913's splitNativeMentionSegments and leading-">" label guard.
// Updated for whole Unicode handles in conversational text. Keep the reference
// independent of the production handle scanner and legacy marker iterator.
export type AgentMentionIdentity = {
  userId: string;
  name: string;
  slug: string;
};
import { stripNativeMentionAtoms } from '@deft/shared';
import { BROADCAST_HANDLES, isLeadingSignLabel } from '../../src/lib/mentions.js';

export type PlainAgentMentionResolution = {
  content: string;
  resolvedUserIds: string[];
  ambiguousAliases: string[];
};

/** A plain mention token: `@` plus a maximal run of these characters. */
const TOKEN = /^[\p{L}\p{M}\p{N}_-]+$/u;

/** Check each complete word in context without relying on the live handle pattern. */
function plainHandleAt(text: string, offset: number, length: number): boolean {
  const before = text.slice(0, offset);
  const after = text.slice(offset + length);
  if (/^[/@]|^\.[\p{L}\p{M}\p{N}]/u.test(after)) return false;
  if (before.endsWith('<')) return after.startsWith('>');
  if (before.endsWith('-')) {
    const previous = before.lastIndexOf('@');
    return previous >= 0 && !/[\p{L}\p{M}\p{N}_@.+<-]$/u.test(before.slice(0, previous))
      && /^[\p{L}_][\p{L}\p{M}\p{N}_-]*-$/u.test(before.slice(previous + 1));
  }
  return !/[\p{L}\p{M}\p{N}_@.+]$/u.test(before);
}

// Walk delimiters and lines independently of conversationText. Each character
// position must still refer to the original UTF-16 offset of a possible handle.
function unquotedText(text: string): string {
  const chars = text.split('');
  const tags = /<(blockquote|pre|code|q)\b[^>]*>/gi;
  for (let tag; (tag = tags.exec(text));) {
    const close = new RegExp('</' + tag[1] + '\\s*>', 'gi');
    close.lastIndex = tags.lastIndex;
    tags.lastIndex = close.test(text) ? close.lastIndex : text.length;
    chars.fill(' ', tag.index, tags.lastIndex);
  }
  const prose = chars.join('');
  const ticks = /```|~~~|`/g;
  for (let tick; (tick = ticks.exec(prose));) {
    const end = prose.indexOf(tick[0], ticks.lastIndex);
    if (tick[0] === '`' && (end < 0 || prose.slice(ticks.lastIndex, end).includes('\n'))) continue;
    ticks.lastIndex = end < 0 ? prose.length : end + tick[0].length;
    chars.fill(' ', tick.index, ticks.lastIndex);
  }
  let forwarded = false;
  return chars.join('').split('\n').map(line => {
    const start = line.trimStart();
    const heading = start.replace(/^-+/, '').trimStart().toLowerCase();
    forwarded ||= heading.startsWith('begin forwarded message:') || /^forwarded message\s*[-:]/.test(heading)
      || /^original message\s*-/.test(heading);
    if (forwarded || start.startsWith('>') || start.startsWith('&gt;')) return ' '.repeat(line.length);
    const visible = line.split('');
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== '"' && line[i] !== '“') continue;
      const end = line.indexOf(line[i] === '"' ? '"' : '”', i + 1);
      if (end < 0) continue;
      if (line[i - 1] !== '=') visible.fill(' ', i, end + 1);
      i = end;
    }
    return visible.join('');
  }).join('\n');
}

/** The exact handles an agent answers to: its slug, and its display name
 * when the whole name is one token. */
function aliasesForAgent(agent: AgentMentionIdentity) {
  return Array.from(new Set(
    [agent.slug, agent.name].map((value) => value.trim().toLowerCase()).filter((value) => TOKEN.test(value) && !BROADCAST_HANDLES.includes(value)),
  ));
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
 * equals one agent's slug or one-token display name and no other participant
 * (another agent, or a `competingTokens` entry) owns the same token; anything
 * else stays plain text. Native identity atoms are left as-is.
 */
export function frozenNormalizePlainAgentMentions(
  content: string,
  agents: AgentMentionIdentity[],
  competingTokens: string[] = [],
): PlainAgentMentionResolution {
  const ownersByAlias = new Map<string, Set<string>>();
  const agentByUserId = new Map<string, AgentMentionIdentity>();
  const addOwner = (alias: string, owner: string) => {
    const owners = ownersByAlias.get(alias) ?? new Set<string>();
    owners.add(owner);
    ownersByAlias.set(alias, owners);
  };
  for (const agent of agents) {
    agentByUserId.set(agent.userId, agent);
    for (const alias of aliasesForAgent(agent)) addOwner(alias, agent.userId);
  }
  for (const token of competingTokens) {
    const alias = token.trim().toLowerCase();
    if (ownersByAlias.has(alias)) addOwner(alias, `competitor:${alias}`);
  }

  // Odd segments are native identity atoms and are never rewritten.
  const segments = splitNativeMentionSegments(content);
  const resolvedUserIds = new Set<string>();
  const ambiguousAliases = new Set<string>();
  const normalized = segments.map((segment, index) => {
    if (index % 2 === 1 || stripNativeMentionAtoms(segment) === '') return segment;
    const spoken = unquotedText(segment);
    const outsideMarkers = segment.replace(/<@[^|>]+\|[^>]+>/g, marker => ' '.repeat(marker.length));
    return segment.replace(/@([\p{L}_][\p{L}\p{M}\p{N}_-]*)/gu, (match, token: string, offset: number) => {
      if (spoken[offset] !== '@' || outsideMarkers[offset] !== '@' || !plainHandleAt(segment, offset, match.length)) return match;
      const owners = ownersByAlias.get(token.toLowerCase());
      if (!owners) return match;
      if (owners.size !== 1) {
        ambiguousAliases.add(token.toLowerCase());
        return match;
      }
      const agent = agentByUserId.get(Array.from(owners)[0]!)!;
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
