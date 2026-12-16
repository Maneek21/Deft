/** The lowest edge, at most `tallest`, where no row is cut in two; null when everything fits. */
export function wholeRowHeight(bottoms: number[], content: number, tallest: number): number | null {
  if (content <= tallest) return null;
  return bottoms.filter((bottom) => bottom <= tallest).at(-1) ?? null;
}

/** Shortens a long list of choices so that it ends below a whole row instead of through the middle of one. */
export function endOnWholeRow(root: HTMLElement) {
  const list = root.querySelector<HTMLElement>('[role="listbox"]');
  if (!list) return;
  list.style.maxHeight = '';
  const tallest = parseFloat(getComputedStyle(list).maxHeight);
  if (!Number.isFinite(tallest)) return;
  const edge = list.getBoundingClientRect().top - list.scrollTop;
  // The list's own lower edge: its padding and its border.
  const below = parseFloat(getComputedStyle(list).paddingBottom) + parseFloat(getComputedStyle(list).borderBottomWidth);
  const bottoms = [...list.querySelectorAll('[role="option"]')].map((row) => row.getBoundingClientRect().bottom - edge + below);
  const height = wholeRowHeight(bottoms, list.scrollHeight + list.offsetHeight - list.clientHeight, tallest);
  if (height !== null) list.style.maxHeight = `${height}px`;
}
