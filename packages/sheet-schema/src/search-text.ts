// Bounded search-text projection for Spreadsheets v1 (spec §6).
//
// Indexes column headers and evaluated display values up to 100,000 chars,
// excluding raw formula syntax, error codes, internal stable IDs, and bare
// checkbox boolean boilerplate.
import { cellKey } from './ids.js';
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
