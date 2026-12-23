// A person's own sections for their channels in the side menu: how the list is parted, and what each change makes of it.

export const MAX_SPACE_SECTIONS = 20;
export const MAX_SECTION_NAME = 40;

export type SpaceSection = { id: string; name: string; is_open: boolean; space_ids: string[] };

/** The channels of each section and those in none, each in the order the list came in. */
export function partSpaces<T extends { id: string }>(spaces: readonly T[], sections: readonly SpaceSection[]) {
  const sectionOf = new Map(sections.flatMap((section) => section.space_ids.map((id) => [id, section.id] as const)));
  return {
    sections: sections.map((section) => ({ ...section, spaces: spaces.filter((space) => sectionOf.get(space.id) === section.id) })),
    rest: spaces.filter((space) => !sectionOf.has(space.id)),
  };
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
