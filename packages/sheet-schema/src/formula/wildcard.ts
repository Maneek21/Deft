// Linear-time Excel wildcard matcher and bounded substring search (`*`, `?`, `~` escape).
// Case-insensitive, zero RegExp, zero catastrophic backtracking (DoS-safe).

type WildcardAtom =
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'char'; ch: string };

function parseWildcardAtoms(patternLower: string): WildcardAtom[] {
  const atoms: WildcardAtom[] = [];
  for (let i = 0; i < patternLower.length; i += 1) {
    const ch = patternLower[i]!;
    if (
      ch === '~'
      && i + 1 < patternLower.length
      && (patternLower[i + 1] === '*' || patternLower[i + 1] === '?' || patternLower[i + 1] === '~')
    ) {
      atoms.push({ kind: 'char', ch: patternLower[i + 1]! });
      i += 1;
    } else if (ch === '*') {
      if (atoms[atoms.length - 1]?.kind !== 'star') atoms.push({ kind: 'star' });
    } else if (ch === '?') {
      atoms.push({ kind: 'qmark' });
    } else {
      atoms.push({ kind: 'char', ch });
    }
  }
  return atoms;
}

export function matchExcelWildcard(pattern: string, text: string): boolean {
  const atoms = parseWildcardAtoms(pattern.toLowerCase());
  const s = text.toLowerCase();

  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < s.length) {
    const atom = atoms[pi];
    if (atom && (atom.kind === 'qmark' || (atom.kind === 'char' && atom.ch === s[si]))) {
      pi += 1;
      si += 1;
    } else if (atom && atom.kind === 'star') {
      starPi = pi;
      starSi = si;
      pi += 1;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }

  while (pi < atoms.length && atoms[pi]!.kind === 'star') pi += 1;
  return pi === atoms.length;
}

/**
 * Finds the earliest 0-based index >= `startIndex` in `text` where `pattern`
 * matches a prefix of `text.slice(index)` (Excel `SEARCH` semantics), without
 * enumerating substrings. Calls `onStep` periodically so callers can enforce
 * evaluation step and wall-clock budgets. Returns -1 if not found.
 */
export function findExcelWildcardIndex(
  pattern: string,
  text: string,
  startIndex = 0,
  onStep?: (steps: number) => void,
): number {
  const s = text.toLowerCase();
  if (startIndex < 0 || startIndex > s.length) return -1;
  const atoms = parseWildcardAtoms(pattern.toLowerCase());
  if (atoms.length === 0) return startIndex;

  const matchesPrefixAt = (offset: number): boolean => {
    let pi = 0;
    let si = offset;
    let starPi = -1;
    let starSi = -1;
    let localSteps = 0;

    for (;;) {
      while (pi < atoms.length && atoms[pi]!.kind === 'star') {
        starPi = pi;
        starSi = si;
        pi += 1;
      }
      if (pi === atoms.length) {
        if (localSteps > 0) onStep?.(localSteps);
        return true;
      }
      if (si >= s.length) {
        if (localSteps > 0) onStep?.(localSteps);
        return false;
      }
      localSteps += 1;
      if (localSteps >= 64) {
        onStep?.(localSteps);
        localSteps = 0;
      }
      const atom = atoms[pi]!;
      if (atom.kind === 'qmark' || (atom.kind === 'char' && atom.ch === s[si])) {
        pi += 1;
        si += 1;
      } else if (starPi >= 0) {
        pi = starPi + 1;
        starSi += 1;
        si = starSi;
      } else {
        if (localSteps > 0) onStep?.(localSteps);
        return false;
      }
    }
  };

  // Leading `*` already explores every subsequent offset in a single linear pass.
  if (atoms[0]!.kind === 'star') {
    return matchesPrefixAt(startIndex) ? startIndex : -1;
  }

  const first = atoms[0]!;
  for (let i = startIndex; i <= s.length; i += 1) {
    if (first.kind === 'char') {
      const next = s.indexOf(first.ch, i);
      if (next < 0) return -1;
      i = next;
    }
    onStep?.(1);
    if (matchesPrefixAt(i)) return i;
  }
  return -1;
}

export function hasExcelWildcard(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '~' && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      if (next === '*' || next === '?' || next === '~') return true;
      continue;
    }
    if (ch === '*' || ch === '?') return true;
  }
  return false;
}
