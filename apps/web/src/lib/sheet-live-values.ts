// The rows, cells and calculated values of a live sheet, kept up to date as the shared document changes.
//
// When nothing but cells changed, only those cells and what depends on them are calculated again. Everything else, and
// everything uncertain, is read and calculated from the start, so both ways always give the same sheet.
import type * as Y from 'yjs';
import {
  normalizeCellRawValue,
  parseCellKey,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  SheetEvaluator,
  yDocToSnapshot,
  type CellRawValue,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';

export type SheetValues = { snapshot: SheetSnapshotV1; computed: SheetComputedV1 };

/** A larger change is calculated from the start: it is about as fast, and never slower. */
const MOST_CELLS_AT_ONCE = 1_000;
/** A short calculation that takes longer than this is given up for a whole one, and not tried again until more than cells change. */
const LONGEST_SHORT_MS = 500;

type Known = SheetValues & { rows: Set<string>; cols: Set<string>; populated: number };

export class LiveSheetValues {
  private readonly evaluator = new SheetEvaluator();
  /** The last sheet given out, while the evaluator holds exactly that sheet. */
  private known: Known | null = null;
  private tooSlow = false;

  /** `timeZone` is the workspace's, for TODAY() and NOW(). */
  constructor(private readonly ydoc: Y.Doc, private readonly timeZone?: string) {}

  /** The sheet after `change`, or as it is now. Objects given out before are never changed. Throws on a sheet that is not valid. */
  read(change?: Y.Transaction): SheetValues {
    const known = this.known;
    this.known = null;
    this.known = (known && change && this.afterCells(known, change)) || this.whole();
    return { snapshot: this.known.snapshot, computed: this.known.computed };
  }

  private whole(): Known {
    const snapshot = yDocToSnapshot(this.ydoc);
    this.evaluator.loadSnapshot(snapshot);
    const computed = this.evaluator.evaluateAll({ timeZone: this.timeZone });
    return { snapshot, computed, rows: new Set(snapshot.rows), cols: new Set(snapshot.cols), populated: Object.keys(snapshot.cells).length };
  }

  /** The sheet when only cells changed, or null when it has to be read as a whole. */
  private afterCells(known: Known, change: Y.Transaction): Known | null {
    const yCells = this.ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
    const keys = change.changed.size === 1 ? [...change.changed].find(([type]) => Object.is(type, yCells))?.[1] : undefined;
    if (!keys) this.tooSlow = false;
    if (!keys || keys.size > MOST_CELLS_AT_ONCE || this.tooSlow || !this.evaluator.matchesFullEvaluation()) return null;

    const changes: Record<string, CellRawValue | null> = {};
    let { populated } = known;
    for (const key of keys) {
      const parsed = key === null ? null : parseCellKey(key);
      if (key === null || !parsed) return null;
      // A cell of a deleted row can still be written, and is not part of the sheet.
      if (!known.rows.has(parsed.rowId) || !known.cols.has(parsed.colId)) continue;
      const value = normalizeCellRawValue(yCells.get(key));
      if (value !== null) populated += 1;
      if (known.snapshot.cells[key] !== undefined) populated -= 1;
      changes[key] = value;
    }
    if (populated > SHEET_LIMITS.maxPopulatedCells) return null;

    const now = new Date();
    const calculated = this.evaluator.applyCellChanges(changes, { now, timeZone: this.timeZone, recalcVolatile: true, maxDurationMs: LONGEST_SHORT_MS });
    if (!this.evaluator.matchesFullEvaluation()) {
      this.tooSlow = Date.now() - now.getTime() >= LONGEST_SHORT_MS;
      return null;
    }

    const cells = { ...known.snapshot.cells };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete cells[key];
      else cells[key] = value;
    }
    const values = { ...known.computed.values };
    for (const key of calculated) {
      const value = this.evaluator.getComputed(key);
      if (value.t === 'empty') delete values[key];
      else values[key] = value;
    }
    return {
      ...known,
      populated,
      snapshot: { ...known.snapshot, cells },
      computed: { ...known.computed, computedAt: now.toISOString(), hasVolatile: this.evaluator.hasVolatile, values },
    };
  }
}
