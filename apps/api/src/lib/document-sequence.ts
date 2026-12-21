/** Contiguous tokens shared by two sequences, in order. */
export type Match = { a: number; b: number; length: number };

/** Compare the middle only. History can omit a large diff, live edits still need anchors. */
export function matchingRanges(a: string[], b: string[], maxCells: number, keepAnchors = false) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const matches: Match[] = [];
  const keep = (i: number, j: number, length: number) => {
    if (!length) return;
    const last = matches.at(-1);
    if (last && last.a + last.length === i && last.b + last.length === j) last.length += length;
    else matches.push({ a: i, b: j, length });
  };
  keep(0, 0, start);
  const cells = n * m;
  if (cells > maxCells) {
    if (!keepAnchors) return null;
    uniqueMatches(a, b, start, endA, endB, keep);
  } else if (cells) {
    // Longest common subsequence of the suffixes from i and j.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] = a[start + i] === b[start + j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        keep(start + i, start + j, 1);
        i++;
        j++;
      } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) i++;
      else j++;
    }
  }
  keep(endA, endB, a.length - endA);
  return { matches, cells: cells > maxCells ? 0 : cells };
}

/** Keep tokens occurring once on both sides, in order, and extend across identical neighbours. */
function uniqueMatches(a: string[], b: string[], start: number, endA: number, endB: number,
  keep: (i: number, j: number, length: number) => void) {
  // A change at each end often leaves the entire interior intact. Verify every
  // token before retaining it, without building an index of the unchanged text.
  if (endA === endB && endA - start > 2) {
    let i = start + 1;
    while (i < endA - 1 && a[i] === b[i]) i++;
    if (i === endA - 1) {
      keep(start + 1, start + 1, endA - start - 2);
      return;
    }
  }

  const positions = new Map<string, number>();
  for (let i = start; i < endA; i++) {
    const token = a[i]!;
    positions.set(token, positions.has(token) ? -1 : i);
  }
  const inB = new Int32Array(endA - start).fill(-1);
  for (let j = start; j < endB; j++) {
    const i = positions.get(b[j]!);
    if (i !== undefined && i >= 0) inB[i - start] = inB[i - start] === -1 ? j : -2;
  }

  // Only pay for a longest increasing subsequence if the unique words were reordered.
  const ordered: number[] = [];
  let sorted = true;
  for (const j of inB) {
    if (j < 0) continue;
    if (j < (ordered.at(-1) ?? -1)) sorted = false;
    ordered.push(j);
  }
  const selected = sorted ? null : longestIncreasing(ordered);
  let left = start;
  let right = start;
  for (let k = 0; k <= ordered.length; k++) {
    if (selected && k < ordered.length && !selected.has(k)) continue;
    const j = ordered[k] ?? endB;
    const i = j === endB ? endA : positions.get(b[j]!)!;
    let prefix = 0;
    while (left + prefix < i && right + prefix < j && a[left + prefix] === b[right + prefix]) prefix++;
    keep(left, right, prefix);
    let suffix = 0;
    while (i - suffix > left + prefix && j - suffix > right + prefix && a[i - suffix - 1] === b[j - suffix - 1]) suffix++;
    keep(i - suffix, j - suffix, suffix + (j === endB ? 0 : 1));
    left = i + 1;
    right = j + 1;
  }
}

/** The positions (indexes into `values`) of one longest strictly increasing subsequence. */
export function longestIncreasing(values: number[]): Set<number> {
  const tails: number[] = [];
  const previous = new Array<number>(values.length).fill(-1);
  for (let k = 0; k < values.length; k += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (values[tails[mid]!]! < values[k]!) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) previous[k] = tails[lo - 1]!;
    tails[lo] = k;
  }
  const kept = new Set<number>();
  for (let k = tails.length ? tails[tails.length - 1]! : -1; k !== -1; k = previous[k]!) kept.add(k);
  return kept;
}
