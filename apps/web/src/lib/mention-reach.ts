import { api } from './api';

/**
 * Where a person is being tagged (M2): a chat (its name, or null for a direct
 * message or group DM) or a document. The warning under the composer or the
 * editor says who won't be told because they aren't in the chat or can't open
 * the document.
 */
export type MentionReachContext =
  | { kind: 'space'; id: string; label: string | null }
  | { kind: 'document'; id: string };

/** The most people POST /api/native-mentions/reach answers about per question (the API's own limit). */
export const MENTION_REACH_MAX = 20;

/** One tagged person, as POST /api/native-mentions/reach answers. */
export type MentionReachItem = { id: string; name: string; will_notify: boolean; reason?: string };

export function mentionReachNote(context: MentionReachContext, name: string): string {
  if (context.kind === 'document') return `${name} can’t open this document and won’t be notified`;
  return context.label
    ? `${name} isn’t in #${context.label} and won’t be notified`
    : `${name} isn’t in this conversation and won’t be notified`;
}

type JsonNode = { type?: string; attrs?: Record<string, unknown> | null; content?: JsonNode[] };

/**
 * The people tagged in editor content (its JSON): @-references to a person
 * (`nativeMention`) and chat mentions (`mention`), never @here, @all or a
 * task, wiki page or document reference.
 */
export function taggedPeopleIn(doc: JsonNode): Set<string> {
  const found = new Set<string>();
  const visit = (node: JsonNode) => {
    const id = taggedPersonId(node.type ?? '', node.attrs ?? {});
    if (id) found.add(id);
    for (const child of node.content ?? []) visit(child);
  };
  visit(doc);
  return found;
}

/** The person a node tags (`taggedPeopleIn`'s rule for one node, by its type name and attributes), or null. */
export function taggedPersonId(type: string, attrs: Record<string, unknown>): string | null {
  const id = type === 'nativeMention' && attrs.kind === 'person' ? attrs.id : type === 'mention' ? attrs.uuid : null;
  return typeof id === 'string' && id && id !== 'here' && id !== 'all' ? id : null;
}

/**
 * Whether each of `personIds` will be told, asked as the signed-in person. An
 * empty list when the answer is refused (they aren't in the chat, can't edit
 * the document) or fails: no warning is shown then.
 */
export async function fetchMentionReach(context: MentionReachContext, personIds: string[]): Promise<MentionReachItem[]> {
  if (personIds.length === 0) return [];
  try {
    const response = await api.post('/api/native-mentions/reach', {
      context: { kind: context.kind, id: context.id }, person_ids: personIds,
    });
    if (!response.ok) return [];
    const body = await response.json() as { items?: unknown };
    return Array.isArray(body.items) ? body.items.filter((item): item is MentionReachItem =>
      !!item && typeof item === 'object' && typeof (item as MentionReachItem).id === 'string'
      && typeof (item as MentionReachItem).name === 'string' && typeof (item as MentionReachItem).will_notify === 'boolean') : [];
  } catch {
    return [];
  }
}
