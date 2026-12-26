import type { Node as PmNode } from '@tiptap/pm/model';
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
  if (prefix.length < 3 || /\s/.test(query.trimStart())) return null;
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

/** A picked task is inserted as a text node with its readable identifier, for example `#RC-1001 `: with the # the message shows it as a link. */
export function taskSelectionContent(task: { project_prefix: string; number: number }) {
  return [{ type: 'text', text: `#${task.project_prefix}-${task.number} ` }];
}

export function mentionQueryAtCursor(text: string) {
  const match = text.match(/(?:^|[\s(>])(@+([^\s@]*))$/);
  return match ? { query: match[2], length: match[1].length } : null;
}

/** The words an @ list looks for: any letters and signs (José, O'Neil, Dr.), a space between them and one after the last. */
const SPOKEN_WORDS = '[^\\s@]+(?: [^\\s@]+)* ?';
/** The most characters of several words: what goes on longer is no name. */
const MOST_WORDS = 80;

/** The words after an @ that ends `text`, where `start` is what comes before them, the @ included. */
export function mentionWordsAtEnd(text: string, start: string): { query: string; length: number } | null {
  const match = text.match(new RegExp(`${start}(${SPOKEN_WORDS})$`));
  return match && match[2]!.length <= MOST_WORDS ? { query: match[2]!, length: match[1]!.length + match[2]!.length } : null;
}

/**
 * The words after the last @ (mentionWordsAtEnd): "@Jonah B" looks for "Jonah B". Whether
 * the @ list is open for them is up to what still fits (`fitsMentionQuery`).
 */
export function mentionLookupAtCursor(text: string) {
  return mentionQueryAtCursor(text) ?? mentionWordsAtEnd(text, '(?:^|[\\s(>])(@+)');
}

/** One word is found anywhere in a name. More words, or a word and a space, are found where a word of the name begins. */
export function fitsMentionQuery(name: string, query: string): boolean {
  const value = query.toLowerCase();
  return /\s/.test(value) ? ` ${name.toLowerCase()}`.includes(` ${value}`) : name.toLowerCase().includes(value);
}

const isMentionName = (query: string) => {
  const value = query.toLowerCase();
  return (name: string) => name.toLowerCase() === value;
};

/** A whole name or handle and a space: it is written out, so the @ list rests until another letter comes. */
export function isWrittenOut(query: string, names: Iterable<string>): boolean {
  return query.endsWith(' ') && [...names].some(isMentionName(query.slice(0, -1)));
}

/** The sections of the @ list, with what is called exactly as typed first: in its section, and its section above the others. */
export function exactMentionFirst<T>(sections: T[][], query: string, namesOf: (item: T) => string[]): T[][] {
  const split = sections.map((items) => {
    const exact = query ? items.filter((item) => namesOf(item).some(isMentionName(query))) : [];
    return { exact: exact.length > 0, items: [...exact, ...items.filter((item) => !exact.includes(item))] };
  });
  return [...split.filter((section) => section.exact), ...split.filter((section) => !section.exact)].map((section) => section.items);
}

export function matchingMentionGroups(groups: MentionGroup[], query: string): MentionGroup[] {
  return groups.filter((group) => typeof group?.id === 'string' && !!group.id
    && typeof group.name === 'string' && typeof group.handle === 'string'
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(group.handle)
    && (fitsMentionQuery(group.handle, query) || fitsMentionQuery(group.name, query)));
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

/** Written out in full, @here or @all stands above the people and tasks that match it too. */
export function isWholeBroadcast(query: string): boolean {
  return ['here', 'all'].includes(query.toLowerCase());
}

export function mentionSelectionContent(selected: MentionSelection) {
  if (selected.type === 'group') return [{ type: 'text', text: `@${selected.handle} ` }];
  return [
    { type: 'mention', attrs: { uuid: selected.id, name: selected.name } },
    { type: 'text', text: ' ' },
  ];
}
