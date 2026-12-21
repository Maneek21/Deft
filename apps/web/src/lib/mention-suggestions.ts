import type { Node as PmNode } from '@tiptap/pm/model';
import { findSuggestionMatch, type Trigger } from '@tiptap/suggestion';
import type { NativeProjection } from './native-mentions';

export type MentionSelection =
  | { type: 'person'; id: string; name: string }
  | { type: 'group'; id: string; name: string; handle: string };

export type MentionGroup = { id: string; name: string; handle: string; member_count?: number };

export const AI_APPS = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex' } as const;
export type AiHandle = keyof typeof AI_APPS;
const AI_HANDLES = Object.keys(AI_APPS) as AiHandle[];

export type MentionIdentity = {
  name: string;
  kind?: string;
  role?: string;
  agent_slug?: string | null;
  handle_aliases?: string[] | null;
  agent_handle_aliases?: string[] | null;
};

function normalizeHandleToken(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : '';
}

export function normalizedMemberAliases(member: MentionIdentity): string[] {
  const aliases = member.handle_aliases ?? member.agent_handle_aliases;
  return Array.isArray(aliases) ? aliases.map(normalizeHandleToken).filter(Boolean) : [];
}

/** Suggest setup after three letters. Only an agent with this exact name, slug or alias owns the handle. */
export function findUnboundAiHandle(query: string, members: readonly MentionIdentity[], results: readonly NativeProjection[] = []): AiHandle | null {
  const prefix = normalizeHandleToken(query);
  if (prefix.length < 3) return null;
  const handle = AI_HANDLES.find(name => name.startsWith(prefix));
  if (!handle) return null;
  // Native search has current display names. The member list also knows slugs and aliases.
  if (results.some(item => item.group === 'Agents' && normalizeHandleToken(item.label) === handle)) return null;
  const bound = members.some(member => member.kind === 'agent' && (
    normalizeHandleToken(member.name) === handle || normalizeHandleToken(member.agent_slug) === handle
    || normalizedMemberAliases(member).includes(handle)
  ));
  return bound ? null : handle;
}

/**
 * Text before the cursor for the @ and # popups. A hard break or a block
 * boundary reads as a newline, so a query never spans a line break.
 */
export function suggestionTextBefore(doc: PmNode, to: number, from = 0): string {
  return doc.textBetween(from, to, '\n', (leaf) => leaf.type.name === 'hardBreak' ? '\n' : '');
}

export function taskQueryAtCursor(text: string) {
  const match = text.match(/#(\w*)$/);
  return match ? { query: match[1]!, length: match[0].length } : null;
}

/** A picked task is inserted as a text node with its readable identifier, for example `RC-1001 `. */
export function taskSelectionContent(task: { project_prefix: string; number: number }) {
  return [{ type: 'text', text: `${task.project_prefix}-${task.number} ` }];
}

// A dash in a handle stays part of it unless another @ starts there.
export function followsHandleDash(text: string, at: number): boolean {
  return text[at - 1] === '-' && /@[\p{L}_][\p{L}\p{M}\p{N}_-]*-$/u.test(text.slice(0, at));
}

export function chatMentionMatch(trigger: Trigger) {
  const text = trigger.$position.nodeBefore?.text ?? '';
  return findSuggestionMatch(followsHandleDash(text, text.lastIndexOf('@'))
    ? { ...trigger, allowedPrefixes: null } : trigger);
}

export function mentionQueryAtCursor(text: string) {
  const match = text.match(/(?<!@)@+([\w-]*)$/);
  if (!match) return null;
  const at = text.length - match[0].length;
  if (at && !/[\s(>]/.test(text[at - 1]!) && !followsHandleDash(text, at)) return null;
  return { query: match[1], length: match[0].length };
}

export function matchingMentionGroups(groups: MentionGroup[], query: string): MentionGroup[] {
  const value = query.toLowerCase();
  return groups.filter((group) => typeof group?.id === 'string' && !!group.id
    && typeof group.name === 'string' && typeof group.handle === 'string'
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(group.handle)
    && (group.handle.includes(value) || group.name.toLowerCase().includes(value)));
}

export function supportsChatBroadcasts(spaceType: string): boolean {
  return spaceType === 'public' || spaceType === 'private';
}

/** Offer @here and @all only when composing a top-level channel message. */
export function broadcastMentionOptions(query: string, where: { directMessage: boolean }): Array<'here' | 'all'> {
  if (where.directMessage) return [];
  const value = query.toLowerCase();
  return (['here', 'all'] as const).filter((name) => name.includes(value));
}

export function mentionSelectionContent(selected: MentionSelection) {
  if (selected.type === 'group') return [{ type: 'text', text: `@${selected.handle} ` }];
  return [
    { type: 'mention', attrs: { uuid: selected.id, name: selected.name } },
    { type: 'text', text: ' ' },
  ];
}
