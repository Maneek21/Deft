/**
 * Settings · People: the detail pane only ever shows someone the list shows.
 * When a filter or a search hides the selected person, the selection moves to
 * the first person still listed, or clears when nobody is (Q11): actions such
 * as Recovery link, Guest or Remove never stay on screen for someone not shown.
 */
export function selectionInList(selectedId: string | null, listedIds: readonly string[]): string | null {
  if (selectedId !== null && listedIds.includes(selectedId)) return selectedId;
  return listedIds[0] ?? null;
}
