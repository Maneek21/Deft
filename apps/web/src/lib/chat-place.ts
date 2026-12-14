import type { SenderKind } from './message-sender';

export type ChatPlace = { id: string; name: string; type?: string; member_ids?: string[] };
export type PlacePerson = { id: string; name: string; avatar_url?: string | null; kind?: SenderKind };

/**
 * How a chat is written in a list or a sentence: "#launch" for a channel, and for a direct message the other people
 * in it. A direct message is stored under everyone's names, the reader's too, so its own name is only the fallback
 * for someone this screen does not know.
 */
export function chatPlace(space: ChatPlace, me: { id: string; name: string } | null | undefined, known: PlacePerson[] = []): { people: PlacePerson[] | null; label: string; said: string } {
  if (space.type !== 'dm' && space.type !== 'group_dm') return { people: null, label: space.name, said: `#${space.name}` };
  const ids = (space.member_ids ?? []).filter((id) => id !== me?.id);
  const people = ids.map((id) => known.find((person) => person.id === id)).filter((person): person is PlacePerson => Boolean(person));
  const names = people.length > 0 && people.length === ids.length
    ? people.map((person) => person.name)
    : space.name.split(',').map((name) => name.trim()).filter((name) => name && name !== me?.name);
  const label = names.join(', ') || space.name;
  return { people: people.length > 0 ? people : [{ id: space.id, name: label }], label, said: label };
}
