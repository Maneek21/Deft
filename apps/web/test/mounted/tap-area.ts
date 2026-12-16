// A pill's tap area (170): it shows 32 px high and takes a tap over 44 by 44, from an unseen ::after. The whole 44 px
// around its middle has to be there: the control is brought to the middle of the screen and of any row that scrolls, and
// a tap just inside each of the four edges has to reach it. A side that something cuts off counts as missed.
export const takes44 = (locator: any): Promise<boolean> => locator.evaluate((el: HTMLElement) => {
  // Every scroll is put back afterwards, so places a test read before stay true.
  const kept: Array<[Element, number, number]> = [];
  for (let node = el.parentElement; node; node = node.parentElement) kept.push([node, node.scrollTop, node.scrollLeft]);
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2, y = box.top + box.height / 2;
  const w = Math.max(box.width, 44) / 2 - 1, h = Math.max(box.height, 44) / 2 - 1;
  const whole = [[x, y - h], [x, y + h], [x - w, y], [x + w, y]].every(([px, py]) => {
    const hit = document.elementFromPoint(px!, py!);
    return !!hit && el.contains(hit);
  });
  for (const [node, top, left] of kept) { node.scrollTop = top; node.scrollLeft = left; }
  return whole;
});

/**
 * The size a finger gets: the box; or, where a slim control is smaller than 44 and the taps just inside the 44 px around
 * its middle do reach it, at least 44 by 44. Where they do not, the box, so the size that fails is the one reported.
 */
export const tapSize = async (locator: any): Promise<{ width: number; height: number }> => {
  const box = await locator.boundingBox();
  if (!box || (box.width >= 43.5 && box.height >= 43.5) || !(await takes44(locator))) return box;
  return { width: Math.max(box.width, 44), height: Math.max(box.height, 44) };
};

/**
 * Where neighbours get in each other's way. Each control's tap area is at least 44 by 44 around its middle; no two of
 * them may cross, and a tap just inside any edge of one, the boundary to its neighbour included, reaches it. The
 * locator finds the controls of one row or grid. An empty list is the answer wanted.
 */
export const tapFaults = (locator: any): Promise<string[]> => locator.evaluateAll((all: HTMLElement[]) => {
  const shown = all.filter((el) => el.getClientRects().length > 0);
  if (shown.length < 2) return [`${shown.length} controls found, neighbours are wanted`];
  shown[0]!.scrollIntoView({ block: 'center', inline: 'nearest' });
  const areas = shown.map((el) => {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const w = Math.max(box.width, 44) / 2, h = Math.max(box.height, 44) / 2;
    const name = (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 24);
    return { el, name, x, y, left: x - w, right: x + w, top: y - h, bottom: y + h };
  });
  const faults: string[] = [];
  areas.forEach((a, i) => {
    for (const b of areas.slice(i + 1)) {
      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) faults.push(`${a.name} and ${b.name} share tap area`);
    }
  });
  for (const a of areas) {
    // The middle of each side, and off to both sides on the top and bottom, where a neighbour on another line may sit.
    for (const [px, py] of [[a.x, a.top + 1], [a.x, a.bottom - 1], [a.left + 1, a.y], [a.right - 1, a.y], [a.x - 14, a.top + 1], [a.x + 14, a.top + 1], [a.x - 14, a.bottom - 1], [a.x + 14, a.bottom - 1]]) {
      if (py! < 0 || py! > window.innerHeight || px! < 0 || px! > window.innerWidth) continue;
      const hit = document.elementFromPoint(px!, py!);
      if (!hit || !a.el.contains(hit)) faults.push(`${a.name}: a tap at ${Math.round(px! - a.x)},${Math.round(py! - a.y)} from its middle reaches ${(hit?.textContent || hit?.tagName || 'nothing').trim().slice(0, 24)}`);
    }
  }
  return faults;
});
