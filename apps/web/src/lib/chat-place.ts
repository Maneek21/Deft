import type { SenderKind } from './message-sender';

/** `past_members`: the people in a direct chat that `member_ids` leaves out, as they left the workspace (`left`) or are paused. */
export type ChatPlace = { id: string; name: string; type?: string; member_ids?: string[]; past_members?: Array<{ id: string; name: string; left?: boolean }> };
export type PlacePerson = { id: string; name: string; avatar_url?: string | null; kind?: SenderKind };

export const isDirectChat = (type: string | undefined) => type === 'dm' || type === 'group_dm';

/**
 * How a chat is written in a list or a sentence: "#launch" for a channel, and for a direct message the other people
 * in it, or the reader where nobody else is. The reader is left out by id, never by name. A direct message is stored
 * under everyone's names, the reader's too: where nothing says who somebody in it is, that whole name is shown.
 */
export function chatPlace(space: ChatPlace, me: { id: string } | null | undefined, known: PlacePerson[] = []): { people: PlacePerson[] | null; label: string; said: string } {
  if (!isDirectChat(space.type)) return { people: null, label: space.name, said: `#${space.name}` };
  const past = space.past_members ?? [];
  const everyone = [...(space.member_ids ?? []), ...past.map((person) => person.id)];
  const others = everyone.filter((id) => id !== me?.id);
  const ids = others.length > 0 ? others : everyone;
  const people = ids.map((id) => known.find((person) => person.id === id) ?? past.find((person) => person.id === id)).filter((person): person is PlacePerson => Boolean(person));
  if (people.length > 0 && people.length === ids.length) {
    const label = people.map((person) => person.name).join(', ');
    return { people, label, said: label };
  }
  const names = space.type === 'group_dm' ? space.name.split(',') : [space.name];
  return { people: names.map((name, index) => ({ id: `${space.id}:${index}`, name: name.trim() })), label: space.name, said: space.name };
}

/** What a direct chat says over its message box when everybody else in it has left the workspace; null otherwise. */
export function leftAloneNote(space: ChatPlace | undefined, me: { id: string } | null | undefined): string | null {
  if (!space || !isDirectChat(space.type) || (space.member_ids ?? []).some((id) => id !== me?.id)) return null;
  const gone = (space.past_members ?? []).filter((person) => person.id !== me?.id);
  if (gone.length === 0 || !gone.every((person) => person.left)) return null;
  return gone.length === 1
    ? `${gone[0]!.name} is no longer in this workspace and won't see new messages.`
    : "The others in this chat are no longer in this workspace and won't see new messages.";
}
