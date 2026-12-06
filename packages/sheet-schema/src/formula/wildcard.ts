// Linear-time Excel wildcard matcher (`*`, `?`, `~` escape).
// Case-insensitive, zero RegExp, zero backtracking (DoS-safe).

export function matchExcelWildcard(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase();
  const s = text.toLowerCase();
  // Parse pattern into atoms: { kind: 'star' | 'qmark' | 'char', ch?: string }
  const atoms: Array<{ kind: 'star' | 'qmark' | 'char'; ch?: string }> = [];
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i]!;
    if (ch === '~' && i + 1 < p.length && (p[i + 1] === '*' || p[i + 1] === '?' || p[i + 1] === '~')) {
      atoms.push({ kind: 'char', ch: p[i + 1]! });
      i += 1;
    } else if (ch === '*') {
      if (atoms[atoms.length - 1]?.kind !== 'star') atoms.push({ kind: 'star' });
    } else if (ch === '?') {
      atoms.push({ kind: 'qmark' });
    } else {
      atoms.push({ kind: 'char', ch });
    }
  }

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
