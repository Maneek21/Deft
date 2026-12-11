// Bidirectional translation between A1 formulas and canonical stable-ID formulas,
// relative-reference shifting on copy/paste, and range-endpoint shrinking on delete.
import { formatA1Ref, parseA1Ref, parseCellKey } from '../ids.js';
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
 * `a1ToCanonical` for a formula read from a file whose first `headerRows` rows
 * were split off as column names (CSV import with a header row). The file
 * counts those rows, so its `A2` names sheet row 0 when `headerRows` is 1.
 *
 * - A reference below the header rows moves up by `headerRows`; `$` flags are kept.
 * - A single reference into the header rows becomes `#REF!`: no cell holds it.
 * - A range with one end in the header rows starts at the first data row
 *   instead, as when a row at the end of a range is deleted.
 * - A reference past the last row or column becomes `#REF!`, as in `a1ToCanonical`.
 * - A range end that cannot be placed (past the last row or column, or both ends
 *   in the header rows) becomes `#REF!` in place, as in `a1ToCanonical`, so the
 *   cell shows `#PARSE!`. A whole-range `#REF!` is avoided on purpose: SUMIF,
 *   COUNTIF and others count it as a one-cell range and would show 0, not an error.
 *
 * With `headerRows` 0 this is `a1ToCanonical`.
 */
export function a1ToCanonicalBelowHeader(
  formula: string,
  rows: readonly string[],
  cols: readonly string[],
  headerRows: number,
): string {
  if (headerRows <= 0) return a1ToCanonical(formula, rows, cols);
  if (!formula.startsWith('=')) return formula;
  let tokens;
  try {
    tokens = tokenizeFormula(formula);
  } catch {
    return formula;
  }

  const fileRows = rows.length + headerRows;
  /** One end of a reference: `null` when it is off the sheet, `header: true` when it is a header row. */
  const locate = (text: string) => {
    const parsed = parseA1Ref(text, fileRows, cols.length);
    if (!parsed || !cols[parsed.colIndex]) return null;
    return { ...parsed, header: parsed.rowIndex < headerRows, rowIndex: parsed.rowIndex - headerRows };
  };
  const stable = (ref: NonNullable<ReturnType<typeof locate>>, rowIndex: number) => {
    const rowId = rows[rowIndex];
    return rowId ? formatStableRef(rowId, cols[ref.colIndex]!, ref.absRow, ref.absCol) : '#REF!';
  };

  let out = '';
  let cursor = 0;
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]!;
    if (tok.kind === 'eof') break;
    if (tok.kind !== 'a1_ref') continue;
    const start = locate(tok.text);
    const endTok = tokens[t + 1]?.kind === 'colon' && tokens[t + 2]?.kind === 'a1_ref' ? tokens[t + 2]! : null;
    if (endTok) {
      const end = locate(endTok.text);
      t += 2;
      out += formula.slice(cursor, tok.start);
      const inHeader = start?.header && end?.header;
      const place = (ref: ReturnType<typeof locate>) =>
        !ref || inHeader ? '#REF!' : stable(ref, ref.header ? 0 : ref.rowIndex);
      out += `${place(start)}${formula.slice(tok.end, endTok.start)}${place(end)}`;
      cursor = endTok.end;
      continue;
    }
    out += formula.slice(cursor, tok.start);
    out += start && !start.header ? stable(start, start.rowIndex) : '#REF!';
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
 * The formula updates a permanent row sort needs so that formulas behave as
 * they do in Excel, where a reference names a place on the grid. Canonical
 * formulas name rows by stable ID, so without these updates a reference would
 * follow its row to wherever the sort put it, and the two ends of a range
 * would follow two different rows.
 *
 * - A formula in a row that keeps its place keeps its A1 text: `=SUM(B2:B6)`
 *   below the sorted rows is still `=SUM(B2:B6)`, over whatever rows now sit
 *   there.
 * - A formula in a row that moves by `n` rows is rewritten as if it had been
 *   copied there: a relative row reference moves by `n` too (so `=B2*2` stays
 *   a reference to its own row), an absolute (`$`) row reference is unchanged,
 *   and a relative reference pushed off the sheet becomes `#REF!` (the whole
 *   range, when it is one end of a range).
 * - A reference to a row that is not in `oldRows` (a deleted row) is left as
 *   it is, as is a cell whose own row is not in both orders.
 *
 * `newRows` is `oldRows` in another order. Columns are untouched. Returns a
 * map of `cellKey -> updatedCanonicalFormula` for only the cells that changed.
 */
export function rewriteFormulasForRowSort(
  cells: Readonly<Record<string, CellRawValue>>,
  oldRows: readonly string[],
  newRows: readonly string[],
): Record<string, string> {
  const updates: Record<string, string> = {};
  if (oldRows.length !== newRows.length || oldRows.every((id, index) => id === newRows[index])) return updates;
  const oldIndex = new Map<string, number>(oldRows.map((id, index) => [id, index]));
  const newIndex = new Map<string, number>(newRows.map((id, index) => [id, index]));

  for (const [key, raw] of Object.entries(cells)) {
    if (typeof raw !== 'string' || !raw.startsWith('=')) continue;
    const own = parseCellKey(key);
    const from = own ? oldIndex.get(own.rowId) : undefined;
    const to = own ? newIndex.get(own.rowId) : undefined;
    if (from === undefined || to === undefined) continue;
    const moved = to - from;
    let tokens;
    try {
      tokens = tokenizeFormula(raw);
    } catch {
      continue;
    }

    /** The reference as it reads after the sort: `undefined` for no change, `null` for off the sheet. */
    const placed = (text: string): string | null | undefined => {
      const ref = parseStableRefToken(text);
      const shown = ref ? oldIndex.get(ref.rowId) : undefined;
      if (!ref || shown === undefined) return undefined;
      const target = ref.absRow ? shown : shown + moved;
      const rowId = newRows[target];
      if (target < 0 || rowId === undefined) return null;
      return rowId === ref.rowId ? undefined : formatStableRef(rowId, ref.colId, ref.absRow, ref.absCol);
    };

    let out = '';
    let cursor = 0;
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t]!;
      if (tok.kind === 'eof') break;
      if (tok.kind !== 'stable_ref') continue;
      const start = placed(tok.text);
      const endTok = tokens[t + 1]?.kind === 'colon' && tokens[t + 2]?.kind === 'stable_ref' ? tokens[t + 2]! : null;
      if (endTok) {
        const end = placed(endTok.text);
        t += 2;
        if (start === undefined && end === undefined) continue;
        out += raw.slice(cursor, tok.start);
        out += start === null || end === null ? '#REF!' : `${start ?? tok.text}:${end ?? endTok.text}`;
        cursor = endTok.end;
        continue;
      }
      if (start === undefined) continue;
      out += raw.slice(cursor, tok.start) + (start ?? '#REF!');
      cursor = tok.end;
    }
    if (cursor > 0) updates[key] = out + raw.slice(cursor);
  }
  return updates;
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
