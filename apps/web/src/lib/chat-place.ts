import type { SenderKind } from './message-sender';

export type ChatPlace = { id: string; name: string; type?: string; member_ids?: string[] };
export type PlacePerson = { id: string; name: string; avatar_url?: string | null; kind?: SenderKind };

/**
 * How a chat is written in a list or a sentence: "#launch" for a channel, and for a direct message the other people
 * in it. The reader is left out by id, never by name. A direct message is stored under everyone's names, the reader's
 * too: where this screen does not know everyone in it, that whole name is shown.
 */
export function chatPlace(space: ChatPlace, me: { id: string } | null | undefined, known: PlacePerson[] = []): { people: PlacePerson[] | null; label: string; said: string } {
  if (space.type !== 'dm' && space.type !== 'group_dm') return { people: null, label: space.name, said: `#${space.name}` };
  const ids = (space.member_ids ?? []).filter((id) => id !== me?.id);
  const people = ids.map((id) => known.find((person) => person.id === id)).filter((person): person is PlacePerson => Boolean(person));
  if (people.length > 0 && people.length === ids.length) {
    const label = people.map((person) => person.name).join(', ');
    return { people, label, said: label };
  }
  const names = space.type === 'group_dm' ? space.name.split(',') : [space.name];
  return { people: names.map((name, index) => ({ id: `${space.id}:${index}`, name: name.trim() })), label: space.name, said: space.name };
}

/**
 * The chats found for `words`, without the direct messages found only by the reader's own name: it is part of every
 * one's stored name, and none of them shows it.
 */
export function withoutOwnNameMatches<T extends ChatPlace>(found: T[], words: string, ownName: string | undefined, labelOf: (space: T) => string): T[] {
  const typed = words.toLowerCase();
  if (!ownName?.toLowerCase().includes(typed)) return found;
  return found.filter((space) => (space.type !== 'dm' && space.type !== 'group_dm') || labelOf(space).toLowerCase().includes(typed));
}
