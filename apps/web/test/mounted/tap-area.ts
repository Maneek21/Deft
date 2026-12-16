// A pill's tap area (170): it shows 32 px high and takes a tap over 44 by 44, from an unseen ::after. True when a tap just
// inside each edge of the 44 px around its middle reaches it. In a row that scrolls sideways, a side of that area that
// lies outside the row is not asked for.
export const takes44 = (locator: any): Promise<boolean> => locator.evaluate((el: HTMLElement) => {
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2, y = box.top + box.height / 2;
  const w = Math.max(box.width, 44) / 2 - 1, h = Math.max(box.height, 44) / 2 - 1;
  const row = el.closest('.overflow-x-auto, .deft-tabs')?.getBoundingClientRect();
  return [[x, y - h], [x, y + h], [x - w, y], [x + w, y]].every(([px, py]) => {
    if (row && (px! < row.left || px! > row.right)) return true;
    const hit = document.elementFromPoint(px!, py!);
    return !!hit && el.contains(hit);
  });
});
