// Bounded search-text projection for Spreadsheets v1 (spec §6).
//
// Indexes column headers and evaluated display values up to 100,000 chars,
// excluding raw formula syntax, error codes, internal stable IDs, and bare
// checkbox boolean boilerplate.
import { cellKey, parseCellKey } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import type { SheetComputedV1, SheetSnapshotV1 } from './types.js';

export function sheetToSearchText(
  snapshot: SheetSnapshotV1,
  computed: SheetComputedV1,
  maxChars: number = SHEET_LIMITS.maxSearchTextChars,
): string {
  const parts: string[] = [];
  let chars = 0;

  const push = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return true;
    const sep = parts.length > 0 ? 1 : 0;
    if (chars + sep + trimmed.length > maxChars) {
      const remaining = maxChars - chars - sep;
      if (remaining > 0) parts.push(trimmed.slice(0, remaining));
      chars = maxChars;
      return false;
    }
    parts.push(trimmed);
    chars += sep + trimmed.length;
    return true;
  };

  for (const colId of snapshot.cols) {
    const name = snapshot.colMeta[colId]?.name;
    if (name && !push(name)) return parts.join(' ');
  }

  const valueKeys = Object.keys(computed.values);
  if (valueKeys.length === 0) return parts.join(' ');

  if (snapshot.rows.length * snapshot.cols.length > valueKeys.length * 2) {
    const rowIdx = new Map<string, number>();
    for (let i = 0; i < snapshot.rows.length; i += 1) rowIdx.set(snapshot.rows[i]!, i);
    const colIdx = new Map<string, number>();
    for (let i = 0; i < snapshot.cols.length; i += 1) colIdx.set(snapshot.cols[i]!, i);

    const ordered: Array<{ r: number; c: number; d: string }> = [];
    for (const key of valueKeys) {
      const val = computed.values[key];
      if (!val || val.t === 'empty' || val.t === 'error' || val.t === 'boolean' || !val.d) continue;
      const parsed = parseCellKey(key);
      if (!parsed) continue;
      const r = rowIdx.get(parsed.rowId);
      const c = colIdx.get(parsed.colId);
      if (r === undefined || c === undefined) continue;
      if (snapshot.colMeta[parsed.colId]?.type === 'checkbox') continue;
      ordered.push({ r, c, d: val.d });
    }
    ordered.sort((a, b) => (a.r - b.r) || (a.c - b.c));
    for (const entry of ordered) {
      if (!push(entry.d)) return parts.join(' ');
    }
    return parts.join(' ');
  }

  for (const rowId of snapshot.rows) {
    for (const colId of snapshot.cols) {
      const colType = snapshot.colMeta[colId]?.type;
      const val = computed.values[cellKey(rowId, colId)];
      if (!val || val.t === 'empty' || val.t === 'error') continue;
      if (colType === 'checkbox' || val.t === 'boolean') continue;
      if (val.d && !push(val.d)) return parts.join(' ');
    }
  }

  return parts.join(' ');
}
