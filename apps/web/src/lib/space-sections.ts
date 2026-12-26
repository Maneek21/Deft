// A person's own sections for their channels in the side menu: how the list is parted, and what each change makes of it.

import { sessionSWRPath, sessionSWRScope } from './session-cache';

export const SPACE_SECTIONS_PATH = '/api/space-sections';
export const MAX_SPACE_SECTIONS = 20;
export const MAX_SECTION_NAME = 40;

export type SpaceSection = { id: string; name: string; is_open: boolean; space_ids: string[] };

/** Whether a cached SWR key is the person's sections. */
export const isSpaceSectionsKey = (key: unknown): boolean => sessionSWRScope(key) !== null && sessionSWRPath(key as string) === SPACE_SECTIONS_PATH;

/** Whether a name is too long, counted as the server does (nameSchema in apps/api/src/lib/space-sections.ts): an emoji is one character. */
export const isSectionNameTooLong = (name: string): boolean => [...name.normalize('NFC').replace(/\s+/gu, ' ').trim()].length > MAX_SECTION_NAME;

/** The channels of each section and those in none, each in the order the list came in. */
export function partSpaces<T extends { id: string }>(spaces: readonly T[], sections: readonly SpaceSection[]) {
  const parted = sections.map((section) => ({ ...section, spaces: [] as T[] }));
  const listOf = new Map(parted.flatMap((section) => section.space_ids.map((id) => [id, section.spaces] as const)));
  const rest: T[] = [];
  for (const space of spaces) (listOf.get(space.id) ?? rest).push(space);
  return { sections: parted, rest };
}

/** The sections with the channel in `sectionId`, or in none (null). */
export const withChannelIn = (sections: readonly SpaceSection[], spaceId: string, sectionId: string | null): SpaceSection[] => sections.map((section) => ({
  ...section,
  space_ids: [...section.space_ids.filter((id) => id !== spaceId), ...(section.id === sectionId ? [spaceId] : [])],
}));

/** The sections with one of them a place up (-1) or down (1). */
export function withSectionMoved(sections: readonly SpaceSection[], id: string, by: -1 | 1): SpaceSection[] {
  const next = [...sections];
  const from = next.findIndex((section) => section.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= next.length) return next;
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}
