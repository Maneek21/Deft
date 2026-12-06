// Bidirectional translation between A1 formulas and canonical stable-ID formulas,
// relative-reference shifting on copy/paste, and range-endpoint shrinking on delete.
import { formatA1Ref, parseA1Ref } from '../ids.js';
import { SHEET_LIMITS } from '../limits.js';
import type { CellRawValue } from '../types.js';
import { tokenizeFormula } from './lexer.js';
import { parseStableRefToken } from './parser.js';

export function formatStableRef(rowId: string, colId: string, absRow = false, absCol = false): string {
  return `#{${absRow ? '!' : ''}${rowId}:${absCol ? '!' : ''}${colId}}`;
}

/**
 * Converts a human-entered A1 formula (`=SUM(A2:$B$10)`) into canonical
 * stable-ID form (`=SUM(#{r...:c...}:#{!r...:c...})`) for Yjs storage.
 * References outside the current grid become `#REF!`. If the formula has a
 * syntax error (e.g. half-typed string), returns the raw string unchanged so
 * the user's typing is never lost and evaluation reports `#PARSE!`.
 */
export function a1ToCanonical(formula: string, rows: readonly string[], cols: readonly string[]): string {
  if (!formula.startsWith('=')) return formula;
  let tokens;
  try {
    tokens = tokenizeFormula(formula);
  } catch {
    return formula;
  }
  let out = '';
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.kind === 'eof') break;
    out += formula.slice(cursor, tok.start);
    if (tok.kind === 'a1_ref') {
      const parsed = parseA1Ref(tok.text, rows.length, cols.length);
      if (!parsed) {
        out += '#REF!';
      } else {
        const rowId = rows[parsed.rowIndex];
        const colId = cols[parsed.colIndex];
        out += rowId && colId ? formatStableRef(rowId, colId, parsed.absRow, parsed.absCol) : '#REF!';
      }
    } else {
      out += formula.slice(tok.start, tok.end);
    }
    cursor = tok.end;
  }
  out += formula.slice(cursor);
  return out;
}

/**
 * Converts a canonical stable-ID formula back into A1 notation using the
 * current row and column order. Any deleted row or column ID renders as `#REF!`.
 */
export function canonicalToA1(
  formula: string,
  rowIndexMap: ReadonlyMap<string, number>,
  colIndexMap: ReadonlyMap<string, number>,
): string {
  if (!formula.startsWith('=')) return formula;
  let tokens;
  try {
    tokens = tokenizeFormula(formula);
  } catch {
    return formula;
  }
  let out = '';
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.kind === 'eof') break;
    out += formula.slice(cursor, tok.start);
    if (tok.kind === 'stable_ref') {
      const ref = parseStableRefToken(tok.text);
      if (!ref) {
        out += '#REF!';
      } else {
        const rIdx = rowIndexMap.get(ref.rowId);
        const cIdx = colIndexMap.get(ref.colId);
        out += rIdx !== undefined && cIdx !== undefined
          ? formatA1Ref(rIdx, cIdx, ref.absRow, ref.absCol)
          : '#REF!';
      }
    } else {
      out += formula.slice(tok.start, tok.end);
    }
    cursor = tok.end;
  }
  out += formula.slice(cursor);
  return out;
}

/**
 * Shifts relative A1 references inside a formula by `(deltaRow, deltaCol)`
 * during copy/paste while keeping `$`-pinned axes fixed. References shifted
 * outside `[0, maxRows) × [0, maxCols)` become `#REF!`.
 */
export function shiftFormulaRefs(
  a1Formula: string,
  deltaRow: number,
  deltaCol: number,
  maxRows: number = SHEET_LIMITS.maxRows,
  maxCols: number = SHEET_LIMITS.maxCols,
): string {
  if (!a1Formula.startsWith('=') || (deltaRow === 0 && deltaCol === 0)) return a1Formula;
  let tokens;
  try {
    tokens = tokenizeFormula(a1Formula);
  } catch {
    return a1Formula;
  }
  let out = '';
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.kind === 'eof') break;
    out += a1Formula.slice(cursor, tok.start);
    if (tok.kind === 'a1_ref') {
      const parsed = parseA1Ref(tok.text, maxRows, maxCols);
      if (!parsed) {
        out += '#REF!';
      } else {
        const nextRow = parsed.absRow ? parsed.rowIndex : parsed.rowIndex + deltaRow;
        const nextCol = parsed.absCol ? parsed.colIndex : parsed.colIndex + deltaCol;
        if (nextRow < 0 || nextRow >= maxRows || nextCol < 0 || nextCol >= maxCols) {
          out += '#REF!';
        } else {
          out += formatA1Ref(nextRow, nextCol, parsed.absRow, parsed.absCol);
        }
      }
    } else {
      out += a1Formula.slice(tok.start, tok.end);
    }
    cursor = tok.end;
  }
  out += a1Formula.slice(cursor);
  return out;
}

/**
 * Computes targeted formula updates when rows or columns are deleted so that
 * any canonical range (`#{rA:c1}:#{rB:c2}`) whose start or end endpoint was
 * deleted shrinks cleanly inward to the adjacent surviving row/column (or
 * becomes `#REF!` if no rows/columns remain in the range). Single-cell refs
 * to deleted rows/columns are left alone and naturally evaluate to `#REF!`.
 *
 * Returns a map of `cellKey -> updatedCanonicalFormula` for only the cells
 * that actually changed.
 */
export function rewriteDeletedRangeEndpoints(
  cells: Readonly<Record<string, CellRawValue>>,
  oldRows: readonly string[],
  deletedRows: ReadonlySet<string>,
  oldCols: readonly string[],
  deletedCols: ReadonlySet<string>,
): Record<string, string> {
  if (deletedRows.size === 0 && deletedCols.size === 0) return {};
  const oldRowIdx = new Map<string, number>(oldRows.map((id, i) => [id, i]));
  const oldColIdx = new Map<string, number>(oldCols.map((id, i) => [id, i]));

  const shrinkAxis = (
    aId: string,
    bId: string,
    order: readonly string[],
    idxMap: ReadonlyMap<string, number>,
    deleted: ReadonlySet<string>,
  ): [string, string] | null => {
    const iA = idxMap.get(aId);
    const iB = idxMap.get(bId);
    if (iA === undefined || iB === undefined) return null;
    const lo = Math.min(iA, iB);
    const hi = Math.max(iA, iB);
    let newLo = -1;
    let newHi = -1;
    for (let i = lo; i <= hi; i += 1) {
      if (!deleted.has(order[i]!)) {
        if (newLo < 0) newLo = i;
        newHi = i;
      }
    }
    if (newLo < 0) return null;
    return iA <= iB ? [order[newLo]!, order[newHi]!] : [order[newHi]!, order[newLo]!];
  };

  const updates: Record<string, string> = {};
  for (const [key, raw] of Object.entries(cells)) {
    if (typeof raw !== 'string' || !raw.startsWith('=')) continue;
    let tokens;
    try {
      tokens = tokenizeFormula(raw);
    } catch {
      continue;
    }
    let changed = false;
    let out = '';
    let cursor = 0;
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t]!;
      if (tok.kind === 'eof') break;
      if (
        tok.kind === 'stable_ref' &&
        tokens[t + 1]?.kind === 'colon' &&
        tokens[t + 2]?.kind === 'stable_ref'
      ) {
        const startRef = parseStableRefToken(tok.text);
        const endTok = tokens[t + 2]!;
        const endRef = parseStableRefToken(endTok.text);
        if (
          startRef &&
          endRef &&
          (deletedRows.has(startRef.rowId) ||
            deletedRows.has(endRef.rowId) ||
            deletedCols.has(startRef.colId) ||
            deletedCols.has(endRef.colId))
        ) {
          out += raw.slice(cursor, tok.start);
          const nextRows = shrinkAxis(startRef.rowId, endRef.rowId, oldRows, oldRowIdx, deletedRows);
          const nextCols = shrinkAxis(startRef.colId, endRef.colId, oldCols, oldColIdx, deletedCols);
          if (!nextRows || !nextCols) {
            out += '#REF!';
          } else {
            out += `${formatStableRef(nextRows[0], nextCols[0], startRef.absRow, startRef.absCol)}:${formatStableRef(nextRows[1], nextCols[1], endRef.absRow, endRef.absCol)}`;
          }
          cursor = endTok.end;
          changed = true;
          t += 2;
          continue;
        }
      }
    }
    if (changed) {
      out += raw.slice(cursor);
      updates[key] = out;
    }
  }
  return updates;
}
