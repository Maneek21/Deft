// Deterministic spreadsheet formula evaluator with incremental DAG recalculation,
// iterative Tarjan SCC cycle detection (#CYCLE!), volatile tracking, and strict
// DoS bounds (#LIMIT!) across preparation and evaluation.
import { clockIn, formatComputedValue } from '../format.js';
import { cellKey, parseCellKey } from '../ids.js';
import { SHEET_LIMITS } from '../limits.js';
import {
  unescapeLiteralCell,
  type CellRawValue,
  type ColumnMeta,
  type ComputedCellValue,
  type SheetComputedV1,
  type SheetErrorCode,
  type SheetSnapshotV1,
} from '../types.js';
import {
  boolVal,
  compareScalars,
  EMPTY_VAL,
  errVal,
  evalEagerFunction,
  evalLazyFunction,
  LAZY_FUNCTIONS,
  MAX_FORMULA_STRING_CHARS,
  numVal,
  strVal,
  toNumber,
  toScalar,
  toStringVal,
  type EvalRange,
  type EvalRuntime,
  type EvalScalar,
  type EvalValue,
  type ExactLookupCache,
} from './functions.js';
import { FormulaSyntaxError } from './lexer.js';
import { parseFormula, type CellRefNode, type FormulaAst } from './parser.js';

const MAX_CELL_RECURSION = 256;

class EvalLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalLimitError';
  }
}

type RangeBox = {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
};

type ParsedFormulaEntry =
  | { ok: true; ast: FormulaAst }
  | { ok: false; error: SheetErrorCode };

export type EvaluateOptions = {
  /** Deterministic reference clock for TODAY()/NOW(). Defaults to `new Date()`. */
  now?: Date;
  /** The IANA time zone TODAY() and NOW() are read in: the workspace's. UTC when left out. */
  timeZone?: string;
  /** Maximum evaluation steps per pass. Defaults to `SHEET_LIMITS.maxEvalSteps`. */
  maxSteps?: number;
  /** Optional wall-clock limit in ms (e.g. `SHEET_LIMITS.maxServerEvalMs` on server). */
  maxDurationMs?: number;
  /** Internal/pre-computed absolute wall-clock deadline (epoch ms) spanning load + evaluate. */
  deadlineMs?: number;
};

function scalarToComputed(scalar: EvalScalar, col?: ColumnMeta): ComputedCellValue {
  if (scalar.t === 'empty') return { t: 'empty', d: '' };
  if (scalar.t === 'error') return { t: 'error', e: scalar.e, d: scalar.e };
  if (scalar.t === 'boolean') {
    return { t: 'boolean', v: scalar.v, d: scalar.v ? 'TRUE' : 'FALSE' };
  }
  const type = col?.type ?? 'auto';
  if (scalar.t === 'number') {
    if (type === 'auto') {
      const n = Object.is(scalar.v, -0) ? 0 : scalar.v;
      const d = Number.isInteger(n) && Math.abs(n) < 1e12 ? String(n) : String(Number(n.toPrecision(12)));
      return { t: 'number', v: scalar.v, d };
    }
    const out: ComputedCellValue = { t: 'number', v: scalar.v, d: '' };
    out.d = formatComputedValue(out, col);
    return out;
  }
  if (type === 'auto' || type === 'text' || type === 'number' || type === 'currency') {
    return { t: 'string', v: scalar.v, d: scalar.v };
  }
  const out: ComputedCellValue = { t: 'string', v: scalar.v, d: '' };
  out.d = formatComputedValue(out, col);
  return out;
}

function resolveDeadlineMs(opts: Pick<EvaluateOptions, 'maxDurationMs' | 'deadlineMs'>): number | undefined {
  if (opts.deadlineMs !== undefined) return opts.deadlineMs;
  if (opts.maxDurationMs !== undefined) return Date.now() + opts.maxDurationMs;
  return undefined;
}

export class SheetEvaluator {
  private rows: string[] = [];
  private cols: string[] = [];
  private rowIndex = new Map<string, number>();
  private colIndex = new Map<string, number>();
  private colMeta: Record<string, ColumnMeta> = {};
  private cells: Record<string, CellRawValue> = {};

  private parsedFormulas = new Map<string, ParsedFormulaEntry>();
  /** Forward direct cell refs: formulaKey -> Set of referenced cellKeys. */
  private directDeps = new Map<string, Set<string>>();
  /** Reverse direct cell refs: referenced cellKey -> Set of dependent formulaKeys. */
  private directDependents = new Map<string, Set<string>>();
  /** Range subscriptions per formulaKey (in current row/col coordinates). */
  private rangeDeps = new Map<string, RangeBox[]>();
  /** Columns covered by all of `rangeDeps`, one count per range. */
  private rangeColumnCount = 0;
  /** Formula keys that evaluated TODAY() or NOW(). */
  private volatileCells = new Set<string>();
  /** Evaluated scalar cache per populated cell key. */
  private scalars = new Map<string, EvalScalar>();
  /** Formatted computed cache per populated cell key. */
  private computed = new Map<string, ComputedCellValue>();
  /** True when every column in colMeta uses type 'auto'. */
  private allAutoCols = true;
  /** True only during one-shot evaluateSheet (never calls applyCellChanges). */
  private oneShot = false;
  /** Set if `loadSnapshot` exceeded its wall-clock deadline before indexing all formulas. */
  private loadTimedOut = false;
  /** Set when a pass stopped at a limit; stays until everything is evaluated again. */
  private incomplete: SheetComputedV1['incomplete'];
  /** At most this many steps are needed to evaluate every loaded cell in one pass. Infinity: not known, or too many. */
  private stepsForAll = Infinity;

  constructor(snapshot?: SheetSnapshotV1, opts?: Pick<EvaluateOptions, 'maxDurationMs' | 'deadlineMs'>) {
    if (snapshot) {
      this.loadSnapshot(snapshot, opts);
    }
  }

  /** Replaces the entire workbook state and prepares for full evaluation. */
  loadSnapshot(snapshot: SheetSnapshotV1, opts: Pick<EvaluateOptions, 'maxDurationMs' | 'deadlineMs'> = {}): void {
    this.loadSnapshotInternal(snapshot, opts, false);
  }

  private loadSnapshotInternal(
    snapshot: SheetSnapshotV1,
    opts: Pick<EvaluateOptions, 'maxDurationMs' | 'deadlineMs'>,
    oneShot: boolean,
  ): void {
    const deadlineMs = resolveDeadlineMs(opts);
    this.oneShot = oneShot;
    this.rows = oneShot ? snapshot.rows : [...snapshot.rows];
    this.cols = oneShot ? snapshot.cols : [...snapshot.cols];
    this.rebuildAxisMaps();
    this.colMeta = oneShot ? snapshot.colMeta : { ...snapshot.colMeta };
    this.allAutoCols = this.computeAllAutoCols();
    this.cells = oneShot ? snapshot.cells : { ...snapshot.cells };
    this.parsedFormulas.clear();
    this.directDeps.clear();
    this.directDependents.clear();
    this.rangeDeps.clear();
    this.rangeColumnCount = 0;
    this.volatileCells.clear();
    this.scalars.clear();
    this.computed.clear();
    this.loadTimedOut = false;
    this.stepsForAll = Infinity;

    let scanned = 0;
    for (const key in this.cells) {
      if (!Object.prototype.hasOwnProperty.call(this.cells, key)) continue;
      const raw = this.cells[key];
      scanned += 1;
      if (deadlineMs !== undefined && (scanned & 63) === 0 && Date.now() > deadlineMs) {
        this.loadTimedOut = true;
        break;
      }
      if (typeof raw === 'string' && raw.charCodeAt(0) === 61 /* '=' */) {
        this.indexFormula(key, raw);
      }
    }
  }

  private computeAllAutoCols(): boolean {
    for (const colId in this.colMeta) {
      if (!Object.hasOwn(this.colMeta, colId)) continue;
      const type = this.colMeta[colId]?.type;
      if (type !== undefined && type !== 'auto') return false;
    }
    return true;
  }

  /** Evaluates every populated cell in the loaded snapshot. */
  evaluateAll(opts: EvaluateOptions = {}): SheetComputedV1 {
    const deadlineMs = resolveDeadlineMs(opts);
    this.scalars.clear();
    this.computed.clear();
    this.volatileCells.clear();
    this.incomplete = undefined;

    if (this.oneShot) {
      const values: Record<string, ComputedCellValue> = {};
      this.stepsForAll = this.evaluateDirtySet(null, { ...opts, deadlineMs }, values);
      return {
        formatVersion: 1,
        computedAt: (opts.now ?? new Date()).toISOString(),
        hasVolatile: this.volatileCells.size > 0,
        values,
        ...(this.incomplete ? { incomplete: this.incomplete } : {}),
      };
    }

    this.stepsForAll = this.evaluateDirtySet(null, { ...opts, deadlineMs });
    return this.toSheetComputed(opts.now ?? new Date());
  }

  /**
   * Incrementally updates a subset of cell raw values and recalculates only
   * the changed cells plus their transitive dependents (and optionally volatile
   * cells and their transitive dependents). Returns the set of cell keys whose
   * computed value was updated.
   */
  applyCellChanges(
    changes: Readonly<Record<string, CellRawValue | null | undefined>>,
    opts: EvaluateOptions & { recalcVolatile?: boolean } = {},
  ): Set<string> {
    const deadlineMs = resolveDeadlineMs(opts);
    this.loadTimedOut = false;
    const roots = new Set<string>();
    let newEdgeSteps = 0;
    let processed = 0;
    for (const [key, raw] of Object.entries(changes)) {
      processed += 1;
      this.removeFormulaIndex(key);
      if (raw === null || raw === undefined) {
        delete this.cells[key];
        this.scalars.delete(key);
        this.computed.delete(key);
      } else {
        this.cells[key] = raw;
        if (typeof raw === 'string' && raw.startsWith('=')) {
          if (deadlineMs !== undefined && (processed & 63) === 0 && Date.now() > deadlineMs) {
            this.loadTimedOut = true;
          } else {
            this.indexFormula(key, raw);
          }
          // In a pass over every cell, this formula is also compared with the formulas that are not evaluated now.
          newEdgeSteps += this.rangeColumnCount + 2 * this.parsedFormulas.size * (1 + this.columnsInRanges(key));
        }
      }
      roots.add(key);
    }

    // Include volatile cells as roots BEFORE closing over dependents so cells
    // depending on TODAY()/NOW() (e.g. B1 = A1 + 1) are invalidated too.
    if (opts.recalcVolatile) {
      for (const vk of this.volatileCells) roots.add(vk);
    }
    let dirty = this.collectAffected(roots, deadlineMs);
    // If preparation or dependency closure exceeded the deadline, invalidate
    // the entire cache so no downstream cell can retain a stale cached value.
    if (this.loadTimedOut) {
      this.scalars.clear();
      this.computed.clear();
      this.volatileCells.clear();
      dirty = new Set<string>(Object.keys(this.cells));
    } else {
      for (const k of dirty) {
        this.scalars.delete(k);
        this.computed.delete(k);
        this.volatileCells.delete(k);
      }
    }

    this.stepsForAll += newEdgeSteps + this.evaluateDirtySet(dirty, { ...opts, deadlineMs });
    return dirty;
  }

  /**
   * Whether every value is certain to be the one `evaluateAll` would give. False once a limit was reached, or once
   * evaluating every cell in one pass might reach the step limit: which cells become #LIMIT! then depends on the order.
   */
  matchesFullEvaluation(maxSteps: number = SHEET_LIMITS.maxEvalSteps): boolean {
    return this.stepsForAll <= maxSteps;
  }

  /** Updates column metadata (e.g. number/currency/date format) and reformats affected cells. */
  updateColumnMeta(colId: string, meta: ColumnMeta): Set<string> {
    this.colMeta[colId] = meta;
    this.allAutoCols = meta.type === 'auto' ? this.computeAllAutoCols() : false;
    const updated = new Set<string>();
    for (const key of Object.keys(this.cells)) {
      const parsed = parseCellKey(key);
      if (!parsed || parsed.colId !== colId) continue;
      const scalar = this.scalars.get(key);
      if (scalar) {
        this.computed.set(key, scalarToComputed(scalar, meta));
        updated.add(key);
      }
    }
    return updated;
  }

  /** Returns the current computed value for a single cell key (or empty). */
  getComputed(key: string): ComputedCellValue {
    return this.computed.get(key) ?? { t: 'empty', d: '' };
  }

  /** Returns whether any evaluated formula used a volatile function (TODAY/NOW). */
  get hasVolatile(): boolean {
    return this.volatileCells.size > 0;
  }

  /** Exports the full `SheetComputedV1` object for `document_spreadsheets.computed_json`. */
  toSheetComputed(now: Date = new Date()): SheetComputedV1 {
    const values: Record<string, ComputedCellValue> = {};
    for (const [key, val] of this.computed.entries()) {
      if (val.t !== 'empty') values[key] = val;
    }
    return {
      formatVersion: 1,
      computedAt: now.toISOString(),
      hasVolatile: this.volatileCells.size > 0,
      values,
      ...(this.incomplete ? { incomplete: this.incomplete } : {}),
    };
  }

  // ---- Internal helpers ----

  private rebuildAxisMaps(): void {
    this.rowIndex.clear();
    this.colIndex.clear();
    for (let i = 0; i < this.rows.length; i += 1) this.rowIndex.set(this.rows[i]!, i);
    for (let i = 0; i < this.cols.length; i += 1) this.colIndex.set(this.cols[i]!, i);
  }

  private resolveRefPosition(node: CellRefNode): { row: number; col: number } | null {
    if (node.type === 'a1_ref') {
      if (node.rowIndex < 0 || node.rowIndex >= this.rows.length) return null;
      if (node.colIndex < 0 || node.colIndex >= this.cols.length) return null;
      return { row: node.rowIndex, col: node.colIndex };
    }
    const row = this.rowIndex.get(node.rowId);
    const col = this.colIndex.get(node.colId);
    if (row === undefined || col === undefined) return null;
    return { row, col };
  }

  private removeFormulaIndex(key: string): void {
    this.parsedFormulas.delete(key);
    this.volatileCells.delete(key);
    this.rangeColumnCount -= this.columnsInRanges(key);
    this.rangeDeps.delete(key);
    const prev = this.directDeps.get(key);
    if (prev) {
      for (const dep of prev) {
        const rev = this.directDependents.get(dep);
        if (rev) {
          rev.delete(key);
          if (rev.size === 0) this.directDependents.delete(dep);
        }
      }
      this.directDeps.delete(key);
    }
  }

  private indexFormula(key: string, formula: string): void {
    let parsed: ParsedFormulaEntry;
    try {
      parsed = { ok: true, ast: parseFormula(formula) };
    } catch (err) {
      const code: SheetErrorCode = err instanceof FormulaSyntaxError ? err.code : '#PARSE!';
      parsed = { ok: false, error: code };
    }
    this.parsedFormulas.set(key, parsed);
    if (!parsed.ok) return;

    const direct = new Set<string>();
    const ranges: RangeBox[] = [];
    const visit = (node: FormulaAst): void => {
      if (node.type === 'a1_ref' || node.type === 'stable_ref') {
        const pos = this.resolveRefPosition(node);
        if (pos) {
          direct.add(cellKey(this.rows[pos.row]!, this.cols[pos.col]!));
        }
        return;
      }
      if (node.type === 'range') {
        const a = this.resolveRefPosition(node.start);
        const b = this.resolveRefPosition(node.end);
        if (a && b) {
          const minRow = Math.min(a.row, b.row);
          const maxRow = Math.max(a.row, b.row);
          const minCol = Math.min(a.col, b.col);
          const maxCol = Math.max(a.col, b.col);
          const area = (maxRow - minRow + 1) * (maxCol - minCol + 1);
          if (area <= 8) {
            for (let r = minRow; r <= maxRow; r += 1) {
              for (let c = minCol; c <= maxCol; c += 1) {
                direct.add(cellKey(this.rows[r]!, this.cols[c]!));
              }
            }
          } else {
            ranges.push({ minRow, maxRow, minCol, maxCol });
          }
        }
        return;
      }
      if (node.type === 'unary') {
        visit(node.operand);
      } else if (node.type === 'binary') {
        visit(node.left);
        visit(node.right);
      } else if (node.type === 'call') {
        for (const arg of node.args) visit(arg);
      }
    };
    visit(parsed.ast);

    if (direct.size > 0) {
      this.directDeps.set(key, direct);
      if (!this.oneShot) {
        for (const dep of direct) {
          let rev = this.directDependents.get(dep);
          if (!rev) {
            rev = new Set();
            this.directDependents.set(dep, rev);
          }
          rev.add(key);
        }
      }
    }
    if (ranges.length > 0) {
      this.rangeDeps.set(key, ranges);
      this.rangeColumnCount += this.columnsInRanges(key);
    }
  }

  private columnsInRanges(key: string): number {
    let columns = 0;
    for (const box of this.rangeDeps.get(key) ?? []) columns += box.maxCol - box.minCol + 1;
    return columns;
  }

  private collectAffected(roots: ReadonlySet<string>, deadlineMs?: number): Set<string> {
    const affected = new Set<string>();
    const queue: string[] = [];
    for (const r of roots) {
      affected.add(r);
      queue.push(r);
    }

    // A formula with ranges is looked at until it is affected, and not again for every further cell.
    const waiting = new Map(this.rangeDeps);
    for (const r of roots) waiting.delete(r);

    let head = 0;
    let ops = 0;
    while (head < queue.length) {
      ops += 1;
      if (deadlineMs !== undefined && (ops & 255) === 0 && Date.now() > deadlineMs) {
        this.loadTimedOut = true;
        break;
      }
      const curr = queue[head++]!;
      const rev = this.directDependents.get(curr);
      if (rev) {
        for (const dep of rev) {
          if (!affected.has(dep)) {
            affected.add(dep);
            queue.push(dep);
          }
        }
      }
      if (waiting.size > 0) {
        const parsed = parseCellKey(curr);
        if (parsed) {
          const rIdx = this.rowIndex.get(parsed.rowId);
          const cIdx = this.colIndex.get(parsed.colId);
          if (rIdx !== undefined && cIdx !== undefined) {
            for (const [formulaKey, boxes] of waiting) {
              if (affected.has(formulaKey)) {
                waiting.delete(formulaKey);
                continue;
              }
              for (const box of boxes) {
                if (rIdx >= box.minRow && rIdx <= box.maxRow && cIdx >= box.minCol && cIdx <= box.maxCol) {
                  affected.add(formulaKey);
                  queue.push(formulaKey);
                  waiting.delete(formulaKey);
                  break;
                }
              }
            }
          }
        }
      }
    }

    return affected;
  }

  /**
   * Iterative Tarjan SCC over ALL formula-to-formula dependency edges (both
   * direct cell refs and range boxes > 8 cells) inside `dirtyFormulas`.
   *
   * Returns:
   * - `cycles`: every formula participating in a self-loop or multi-node cycle
   *   (marked `#CYCLE!` unconditionally so `IFERROR(A1, 7)` cannot swallow a cycle).
   * - `order`: acyclic formulas in exact reverse-topological (bottom-up) order so
   *   deep chains through direct refs OR ranges evaluate without JS stack overflow
   *   or false `#CYCLE!`.
   */
  private analyzeFormulaGraph(
    dirtyFormulas: ReadonlySet<string>,
    tick: (n?: number) => void,
  ): { cycles: Set<string>; order: string[] } {
    const cycles = new Set<string>();
    const order: string[] = [];
    if (dirtyFormulas.size === 0) return { cycles, order };

    // Index dirty formulas by column so RangeBox dependency lookup is O(formulas in box cols).
    const byCol = new Map<number, Array<{ row: number; key: string }>>();
    for (const key of dirtyFormulas) {
      const parsed = parseCellKey(key);
      if (!parsed) continue;
      const rIdx = this.rowIndex.get(parsed.rowId);
      const cIdx = this.colIndex.get(parsed.colId);
      if (rIdx === undefined || cIdx === undefined) continue;
      let list = byCol.get(cIdx);
      if (!list) {
        list = [];
        byCol.set(cIdx, list);
      }
      list.push({ row: rIdx, key });
    }

    const adjCache = new Map<string, string[]>();
    const selfLoop = new Set<string>();
    const neighborsOf = (u: string): string[] => {
      const cached = adjCache.get(u);
      if (cached) return cached;
      const deps: string[] = [];
      const seen = new Set<string>();

      const direct = this.directDeps.get(u);
      if (direct) {
        tick(Math.max(1, direct.size));
        for (const d of direct) {
          if (!dirtyFormulas.has(d)) continue;
          if (d === u) selfLoop.add(u);
          if (!seen.has(d)) {
            seen.add(d);
            deps.push(d);
          }
        }
      }

      const boxes = this.rangeDeps.get(u);
      if (boxes) {
        for (const box of boxes) {
          for (let c = box.minCol; c <= box.maxCol; c += 1) {
            const colList = byCol.get(c);
            if (!colList) continue;
            tick(Math.max(1, colList.length));
            for (let i = 0; i < colList.length; i += 1) {
              const entry = colList[i]!;
              if (entry.row < box.minRow || entry.row > box.maxRow) continue;
              const d = entry.key;
              if (d === u) selfLoop.add(u);
              if (!seen.has(d)) {
                seen.add(d);
                deps.push(d);
              }
            }
          }
        }
      }

      adjCache.set(u, deps);
      return deps;
    };

    let nextIndex = 0;
    const index = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const tarjanStack: string[] = [];
    const callStack: Array<{ u: string; deps: string[]; nextDep: number }> = [];

    for (const root of dirtyFormulas) {
      if (index.has(root)) continue;
      tick(1);
      index.set(root, nextIndex);
      lowlink.set(root, nextIndex);
      nextIndex += 1;
      tarjanStack.push(root);
      onStack.add(root);
      callStack.push({ u: root, deps: neighborsOf(root), nextDep: 0 });

      while (callStack.length > 0) {
        const frame = callStack[callStack.length - 1]!;
        if (frame.nextDep < frame.deps.length) {
          tick(1);
          const v = frame.deps[frame.nextDep++]!;
          if (!index.has(v)) {
            index.set(v, nextIndex);
            lowlink.set(v, nextIndex);
            nextIndex += 1;
            tarjanStack.push(v);
            onStack.add(v);
            callStack.push({ u: v, deps: neighborsOf(v), nextDep: 0 });
          } else if (onStack.has(v)) {
            const cur = lowlink.get(frame.u)!;
            const vIdx = index.get(v)!;
            if (vIdx < cur) lowlink.set(frame.u, vIdx);
          }
        } else {
          callStack.pop();
          const u = frame.u;
          const uLow = lowlink.get(u)!;
          if (callStack.length > 0) {
            const parent = callStack[callStack.length - 1]!.u;
            const pLow = lowlink.get(parent)!;
            if (uLow < pLow) lowlink.set(parent, uLow);
          }
          if (uLow === index.get(u)!) {
            const scc: string[] = [];
            for (;;) {
              const w = tarjanStack.pop()!;
              onStack.delete(w);
              scc.push(w);
              if (w === u) break;
            }
            if (scc.length > 1 || selfLoop.has(u)) {
              for (const node of scc) cycles.add(node);
            } else {
              // Tarjan pops sink SCCs (dependencies) first -> exact bottom-up order!
              order.push(u);
            }
          }
        }
      }
    }

    // Check deadline explicitly before returning analysis (covers dense cyclic graphs).
    tick(0);
    return { cycles, order };
  }

  /** Returns the steps it took, or Infinity when a limit was reached. */
  private evaluateDirtySet(
    dirty: ReadonlySet<string> | null,
    opts: EvaluateOptions,
    directValues?: Record<string, ComputedCellValue>,
  ): number {
    const at = opts.now ?? new Date();
    const now = opts.timeZone ? clockIn(at, opts.timeZone) : at;
    const maxSteps = opts.maxSteps ?? SHEET_LIMITS.maxEvalSteps;
    const deadlineMs = resolveDeadlineMs(opts);
    let steps = 0;
    let nextDeadlineCheck = 256;
    let budgetExceeded = this.loadTimedOut || (deadlineMs !== undefined && Date.now() > deadlineMs);
    let stoppedBy: 'time' | 'steps' = 'time';

    const tick = (n = 1): void => {
      if (budgetExceeded) {
        throw new EvalLimitError('Evaluation budget exceeded');
      }
      steps += n;
      if (steps > maxSteps) {
        budgetExceeded = true;
        stoppedBy = 'steps';
        throw new EvalLimitError(`Evaluation exceeded ${maxSteps} steps`);
      }
      if (deadlineMs !== undefined && (n === 0 || n >= 128 || steps >= nextDeadlineCheck)) {
        nextDeadlineCheck = steps + 256;
        if (Date.now() > deadlineMs) {
          budgetExceeded = true;
          throw new EvalLimitError(`Evaluation exceeded ${opts.maxDurationMs ?? 'deadline'} ms`);
        }
      }
    };

    const visiting = new Set<string>();
    const rangeCache = new Map<string, EvalRange>();
    const lookupCache: ExactLookupCache = {
      vlookup: new WeakMap(),
      hlookup: new WeakMap(),
      match: new WeakMap(),
    };
    const isEmptyEval = this.scalars.size === 0;
    const allAuto = this.allAutoCols;
    const isOneShot = directValues !== undefined;
    const storeComputed = (key: string, val: ComputedCellValue): void => {
      if (directValues !== undefined) {
        if (val.t !== 'empty') directValues[key] = val;
      } else {
        this.computed.set(key, val);
      }
    };
    const storeFormulaScalar = (key: string, sc: EvalScalar): void => {
      this.scalars.set(key, sc);
      const colon = key.indexOf(':');
      const col = colon >= 0 ? this.colMeta[key.slice(colon + 1)] : undefined;
      storeComputed(key, scalarToComputed(sc, col));
    };
    const formatAutoNum = (v: number): string => {
      const n = Object.is(v, -0) ? 0 : v;
      return Number.isInteger(n) && Math.abs(n) < 1e12 ? String(n) : String(Number(n.toPrecision(12)));
    };
    const storePrimitiveFast = (key: string, raw: number | boolean | string): void => {
      if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) {
          storeFormulaScalar(key, errVal('#NUM!'));
          return;
        }
        const v = Object.is(raw, -0) ? 0 : raw;
        if (!isOneShot) this.scalars.set(key, { t: 'number', v });
        if (allAuto) {
          storeComputed(key, { t: 'number', v, d: formatAutoNum(v) });
        } else {
          const colon = key.indexOf(':');
          const col = colon >= 0 ? this.colMeta[key.slice(colon + 1)] : undefined;
          if ((col?.type ?? 'auto') === 'auto') {
            storeComputed(key, { t: 'number', v, d: formatAutoNum(v) });
          } else {
            const out: ComputedCellValue = { t: 'number', v, d: '' };
            out.d = formatComputedValue(out, col);
            storeComputed(key, out);
          }
        }
        return;
      }
      if (typeof raw === 'boolean') {
        if (!isOneShot) this.scalars.set(key, { t: 'boolean', v: raw });
        storeComputed(key, { t: 'boolean', v: raw, d: raw ? 'TRUE' : 'FALSE' });
        return;
      }
      const unesc = raw.charCodeAt(0) === 39 /* "'" */ ? unescapeLiteralCell(raw) : raw;
      if (!isOneShot) this.scalars.set(key, { t: 'string', v: unesc });
      if (allAuto) {
        storeComputed(key, { t: 'string', v: unesc, d: unesc });
      } else {
        const colon = key.indexOf(':');
        const col = colon >= 0 ? this.colMeta[key.slice(colon + 1)] : undefined;
        const type = col?.type ?? 'auto';
        if (type === 'auto' || type === 'text' || type === 'number' || type === 'currency') {
          storeComputed(key, { t: 'string', v: unesc, d: unesc });
        } else {
          const out: ComputedCellValue = { t: 'string', v: unesc, d: '' };
          out.d = formatComputedValue(out, col);
          storeComputed(key, out);
        }
      }
    };

    const evalCell = (key: string, depth: number): EvalScalar => {
      const raw = this.cells[key];
      if (raw === undefined) return EMPTY_VAL;

      if (isOneShot) {
        if (typeof raw === 'number') return numVal(raw);
        if (typeof raw === 'boolean') return boolVal(raw);
        if (raw.charCodeAt(0) !== 61 /* '=' */) {
          return strVal(raw.charCodeAt(0) === 39 /* "'" */ ? unescapeLiteralCell(raw) : raw);
        }
      }

      const cached = this.scalars.get(key);
      if (cached !== undefined) return cached;

      if (!isOneShot) {
        if (typeof raw === 'number') {
          const sc = numVal(raw);
          this.storeScalar(key, sc);
          return sc;
        }
        if (typeof raw === 'boolean') {
          const sc = boolVal(raw);
          this.storeScalar(key, sc);
          return sc;
        }
        if (raw.charCodeAt(0) !== 61 /* '=' */) {
          const sc = strVal(raw.charCodeAt(0) === 39 /* "'" */ ? unescapeLiteralCell(raw) : raw);
          this.storeScalar(key, sc);
          return sc;
        }
      }

      if (visiting.has(key)) {
        return errVal('#CYCLE!');
      }
      if (depth > MAX_CELL_RECURSION) {
        return errVal('#LIMIT!');
      }
      if (budgetExceeded) {
        const sc = errVal('#LIMIT!');
        storeFormulaScalar(key, sc);
        return sc;
      }

      if (typeof raw !== 'string') {
        const sc = typeof raw === 'number' ? numVal(raw) : boolVal(raw);
        return sc;
      }

      const parsed = this.parsedFormulas.get(key);
      if (!parsed) {
        this.indexFormula(key, raw);
      }
      const entry = this.parsedFormulas.get(key);
      if (!entry || !entry.ok) {
        const sc = errVal(entry ? entry.error : '#PARSE!');
        storeFormulaScalar(key, sc);
        return sc;
      }

      const cellCoords = parseCellKey(key);
      const currentRow = cellCoords ? (this.rowIndex.get(cellCoords.rowId) ?? 0) : 0;
      const currentCol = cellCoords ? (this.colIndex.get(cellCoords.colId) ?? 0) : 0;

      visiting.add(key);
      let result: EvalScalar;
      try {
        const rt: EvalRuntime = {
          now,
          currentRow,
          currentCol,
          evalNode: (node) => evalAst(node, rt, depth + 1),
          resolveRefPosition: (node) => this.resolveRefPosition(node),
          tick,
          markVolatile: () => {
            this.volatileCells.add(key);
          },
          lookupCache,
        };
        result = toScalar(evalAst(entry.ast, rt, depth + 1));
      } catch (err) {
        if (err instanceof EvalLimitError) {
          result = errVal('#LIMIT!');
        } else {
          result = errVal('#VALUE!');
        }
      } finally {
        visiting.delete(key);
      }

      storeFormulaScalar(key, result);
      return result;
    };

    const evalAst = (node: FormulaAst, rt: EvalRuntime, depth: number): EvalValue => {
      rt.tick(1);
      switch (node.type) {
        case 'number':
          return numVal(node.value);
        case 'string':
          return strVal(node.value);
        case 'boolean':
          return boolVal(node.value);
        case 'error':
          return errVal(node.code);
        case 'a1_ref':
        case 'stable_ref': {
          const pos = this.resolveRefPosition(node);
          if (!pos) return errVal('#REF!');
          const refKey = cellKey(this.rows[pos.row]!, this.cols[pos.col]!);
          return evalCell(refKey, depth);
        }
        case 'range': {
          const a = this.resolveRefPosition(node.start);
          const b = this.resolveRefPosition(node.end);
          if (!a || !b) return errVal('#REF!');
          const minRow = Math.min(a.row, b.row);
          const maxRow = Math.max(a.row, b.row);
          const minCol = Math.min(a.col, b.col);
          const maxCol = Math.max(a.col, b.col);
          const rowCount = maxRow - minRow + 1;
          const colCount = maxCol - minCol + 1;
          const total = rowCount * colCount;
          if (total > SHEET_LIMITS.maxRangeExpandCells) {
            return errVal('#LIMIT!');
          }
          rt.tick(total);
          const cacheKey = `${minRow}:${maxRow}:${minCol}:${maxCol}`;
          const cachedRange = rangeCache.get(cacheKey);
          if (cachedRange !== undefined) return cachedRange;
          const cells: EvalScalar[] = new Array(total);
          let idx = 0;
          let cacheable = !budgetExceeded;
          for (let r = minRow; r <= maxRow; r += 1) {
            const rId = this.rows[r]!;
            for (let c = minCol; c <= maxCol; c += 1) {
              const cId = this.cols[c]!;
              const k = cellKey(rId, cId);
              if (this.cells[k] === undefined) {
                cells[idx++] = EMPTY_VAL;
              } else {
                if (visiting.has(k)) cacheable = false;
                const sc = evalCell(k, depth);
                if (budgetExceeded) cacheable = false;
                cells[idx++] = sc;
              }
            }
          }
          const range: EvalRange = {
            t: 'range',
            rows: rowCount,
            cols: colCount,
            cells,
            startRow: minRow,
            startCol: minCol,
          };
          if (cacheable) rangeCache.set(cacheKey, range);
          return range;
        }
        case 'unary': {
          const operand = toScalar(evalAst(node.operand, rt, depth));
          if (operand.t === 'error') return operand;
          if (node.op === '+') return operand;
          const n = toNumber(operand);
          if (typeof n === 'string') return errVal(n);
          return node.op === '-' ? numVal(-n) : numVal(n / 100);
        }
        case 'binary': {
          const left = toScalar(evalAst(node.left, rt, depth));
          const right = toScalar(evalAst(node.right, rt, depth));
          if (left.t === 'error') return left;
          if (right.t === 'error') return right;
          if (node.op === '&') {
            const ls = toStringVal(left);
            const rs = toStringVal(right);
            if (ls.length + rs.length > MAX_FORMULA_STRING_CHARS) return errVal('#LIMIT!');
            return strVal(ls + rs);
          }
          if (
            node.op === '=' ||
            node.op === '<>' ||
            node.op === '<' ||
            node.op === '<=' ||
            node.op === '>' ||
            node.op === '>='
          ) {
            const cmp = compareScalars(left, right);
            if (typeof cmp === 'string') return errVal(cmp);
            if (node.op === '=') return boolVal(cmp === 0);
            if (node.op === '<>') return boolVal(cmp !== 0);
            if (node.op === '<') return boolVal(cmp < 0);
            if (node.op === '<=') return boolVal(cmp <= 0);
            if (node.op === '>') return boolVal(cmp > 0);
            return boolVal(cmp >= 0);
          }
          const ln = toNumber(left);
          if (typeof ln === 'string') return errVal(ln);
          const rn = toNumber(right);
          if (typeof rn === 'string') return errVal(rn);
          if (node.op === '+') return numVal(ln + rn);
          if (node.op === '-') return numVal(ln - rn);
          if (node.op === '*') return numVal(ln * rn);
          if (node.op === '/') {
            if (rn === 0) return errVal('#DIV/0!');
            return numVal(ln / rn);
          }
          if (ln === 0 && rn < 0) return errVal('#DIV/0!');
          return numVal(ln ** rn);
        }
        case 'call': {
          if (LAZY_FUNCTIONS.has(node.name)) {
            return evalLazyFunction(node.name, node.args, rt);
          }
          const evaluatedArgs: EvalValue[] = new Array(node.args.length);
          for (let i = 0; i < node.args.length; i += 1) {
            evaluatedArgs[i] = evalAst(node.args[i]!, rt, depth);
          }
          return evalEagerFunction(node.name, evaluatedArgs, rt);
        }
      }
    };

    const dirtyFormulas = new Set<string>();
    if (dirty === null) {
      for (const key in this.cells) {
        if (!Object.prototype.hasOwnProperty.call(this.cells, key)) continue;
        const raw = this.cells[key]!;
        if (typeof raw === 'string' && raw.charCodeAt(0) === 61 /* '=' */) {
          dirtyFormulas.add(key);
        } else if (!budgetExceeded) {
          storePrimitiveFast(key, raw);
        }
      }
    } else {
      for (const key of dirty) {
        const raw = this.cells[key];
        if (raw === undefined) continue;
        if (typeof raw === 'string' && raw.charCodeAt(0) === 61 /* '=' */) {
          dirtyFormulas.add(key);
        } else if (!budgetExceeded && (isEmptyEval || !this.scalars.has(key))) {
          storePrimitiveFast(key, raw);
        }
      }
    }

    if (!budgetExceeded && dirtyFormulas.size > 0) {
      let cycles = new Set<string>();
      let orderedFormulas: string[] = [];
      try {
        const analysis = this.analyzeFormulaGraph(dirtyFormulas, tick);
        cycles = analysis.cycles;
        orderedFormulas = analysis.order;
      } catch (err) {
        if (err instanceof EvalLimitError) {
          budgetExceeded = true;
        } else {
          throw err;
        }
      }

      for (const cycleKey of cycles) {
        storeFormulaScalar(cycleKey, errVal('#CYCLE!'));
      }
      for (const key of orderedFormulas) {
        if (this.cells[key] === undefined) continue;
        if (!this.scalars.has(key)) {
          evalCell(key, 0);
        }
      }
    }

    // Mark any remaining unevaluated cells in `dirty` (when budget/deadline hit) as #LIMIT!.
    if (budgetExceeded) {
      if (dirty === null) {
        let sawAny = false;
        for (const key in this.cells) {
          if (!Object.prototype.hasOwnProperty.call(this.cells, key)) continue;
          sawAny = true;
          if (isOneShot ? !Object.hasOwn(directValues!, key) : !this.scalars.has(key)) {
            storeFormulaScalar(key, errVal('#LIMIT!'));
          }
        }
        if (sawAny) this.incomplete = stoppedBy;
      } else {
        if (dirty.size > 0) this.incomplete = stoppedBy;
        for (const key of dirty) {
          if (this.cells[key] === undefined) continue;
          if (isOneShot ? !Object.hasOwn(directValues!, key) : !this.scalars.has(key)) {
            storeFormulaScalar(key, errVal('#LIMIT!'));
          }
        }
      }
    }
    return budgetExceeded ? Infinity : steps;
  }

  private storeScalar(key: string, scalar: EvalScalar): void {
    this.scalars.set(key, scalar);
    const colon = key.indexOf(':');
    const col = colon >= 0 ? this.colMeta[key.slice(colon + 1)] : undefined;
    this.computed.set(key, scalarToComputed(scalar, col));
  }
}

/** One-shot helper to evaluate a full `SheetSnapshotV1` (used server-side on persist/import/edit).
 * Starts a single wall-clock deadline before preparation (`loadSnapshot`) and carries it
 * through indexing, graph analysis, and evaluation. */
export function evaluateSheet(snapshot: SheetSnapshotV1, opts: EvaluateOptions = {}): SheetComputedV1 {
  const deadlineMs = resolveDeadlineMs(opts);
  const evaluator = new SheetEvaluator();
  evaluator['loadSnapshotInternal'](snapshot, { deadlineMs }, true);
  return evaluator.evaluateAll({ ...opts, deadlineMs });
}
