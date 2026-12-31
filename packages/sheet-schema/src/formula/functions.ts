// 66 curated spreadsheet functions for Spreadsheets v1 (spec §2.2).
// Pure TypeScript, zero external deps, zero eval, deterministic injected clock.
import {
  dateToExcelSerial,
  excelSerialToUtcDate,
  formatExcelDate,
  formatNumberValue,
  MIN_EXCEL_SERIAL,
  parseIsoDateToSerial,
  ymdToExcelSerial,
} from '../format.js';
import { SHEET_LIMITS } from '../limits.js';
import type { SheetErrorCode } from '../types.js';
import type { CellRefNode, FormulaAst } from './parser.js';
import { findExcelWildcardIndex, hasExcelWildcard, matchExcelWildcard } from './wildcard.js';

/** Hard cap on intermediate/result string length produced by formula operators and text functions. */
export const MAX_FORMULA_STRING_CHARS = SHEET_LIMITS.maxCellChars * 4;

/** Internal evaluation scalar value (before display formatting). */
export type EvalScalar =
  | { t: 'empty' }
  | { t: 'number'; v: number }
  | { t: 'string'; v: string }
  | { t: 'boolean'; v: boolean }
  | { t: 'error'; e: SheetErrorCode };

/** 2D rectangular range matrix passed to functions. */
export type EvalRange = {
  t: 'range';
  rows: number;
  cols: number;
  /** Row-major flat list of length `rows * cols`. */
  cells: EvalScalar[];
  startRow: number;
  startCol: number;
};

export type EvalValue = EvalScalar | EvalRange;

export type ExactAxisIndex = {
  nums: Map<number, number>;
  strs: Map<string, number>;
  bools: Map<boolean, number>;
  firstEmpty: number;
  firstEmptyLike: number;
};

export type ExactLookupCache = {
  vlookup: WeakMap<EvalRange, ExactAxisIndex>;
  hlookup: WeakMap<EvalRange, ExactAxisIndex>;
  match: WeakMap<EvalRange, ExactAxisIndex>;
};

export type EvalRuntime = {
  now: Date;
  currentRow: number;
  currentCol: number;
  evalNode: (node: FormulaAst) => EvalValue;
  resolveRefPosition: (node: CellRefNode) => { row: number; col: number } | null;
  tick: (steps?: number) => void;
  markVolatile: () => void;
  lookupCache?: ExactLookupCache;
};

export const EMPTY_VAL: EvalScalar = { t: 'empty' };
export const errVal = (e: SheetErrorCode): EvalScalar => ({ t: 'error', e });
export const numVal = (v: number): EvalScalar => (Number.isFinite(v) ? { t: 'number', v: Object.is(v, -0) ? 0 : v } : errVal('#NUM!'));
export const strVal = (v: string): EvalScalar => ({ t: 'string', v });
export const boolVal = (v: boolean): EvalScalar => ({ t: 'boolean', v });

export function toScalar(v: EvalValue): EvalScalar {
  if (v.t !== 'range') return v;
  return v.cells[0] ?? EMPTY_VAL;
}

export function toNumber(v: EvalScalar): number | SheetErrorCode {
  if (v.t === 'error') return v.e;
  if (v.t === 'empty') return 0;
  if (v.t === 'number') return v.v;
  if (v.t === 'boolean') return v.v ? 1 : 0;
  const trimmed = v.v.trim();
  if (trimmed === '') return 0;
  const cleaned = trimmed.replace(/,/g, '');
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?[0-9]+)?$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : '#NUM!';
  }
  const iso = parseIsoDateToSerial(trimmed);
  if (iso !== null) return iso;
  return '#VALUE!';
}

export function toStringVal(v: EvalScalar): string | SheetErrorCode {
  if (v.t === 'error') return v.e;
  if (v.t === 'empty') return '';
  if (v.t === 'string') return v.v;
  if (v.t === 'boolean') return v.v ? 'TRUE' : 'FALSE';
  return String(Object.is(v.v, -0) ? 0 : v.v);
}

export function toBool(v: EvalScalar): boolean | SheetErrorCode {
  if (v.t === 'error') return v.e;
  if (v.t === 'empty') return false;
  if (v.t === 'boolean') return v.v;
  if (v.t === 'number') return v.v !== 0;
  const upper = v.v.trim().toUpperCase();
  if (upper === 'TRUE') return true;
  if (upper === 'FALSE') return false;
  return '#VALUE!';
}

/** Excel comparison order: empty/number < string < boolean; strings compared case-insensitively. */
export function compareScalars(a: EvalScalar, b: EvalScalar): number | SheetErrorCode {
  if (a.t === 'error') return a.e;
  if (b.t === 'error') return b.e;
  if (a.t === 'empty' && b.t === 'empty') return 0;
  if (a.t === 'empty') {
    if (b.t === 'number') return 0 - b.v;
    if (b.t === 'string') return b.v === '' ? 0 : -1;
    if (b.t === 'boolean') return b.v ? -1 : 0;
  }
  if (b.t === 'empty') {
    if (a.t === 'number') return a.v - 0;
    if (a.t === 'string') return a.v === '' ? 0 : 1;
    if (a.t === 'boolean') return a.v ? 1 : 0;
  }
  if (a.t === 'number' && b.t === 'number') return a.v === b.v ? 0 : a.v < b.v ? -1 : 1;
  if (a.t === 'string' && b.t === 'string') {
    const la = a.v.toLowerCase();
    const lb = b.v.toLowerCase();
    return la === lb ? 0 : la < lb ? -1 : 1;
  }
  if (a.t === 'boolean' && b.t === 'boolean') return a.v === b.v ? 0 : a.v ? 1 : -1;
  const rank = (x: EvalScalar) => (x.t === 'number' ? 0 : x.t === 'string' ? 1 : 2);
  return rank(a) - rank(b);
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function cellMatchesNumber(cell: EvalScalar, target: number): boolean {
  if (cell.t === 'number') return cell.v === target;
  if (cell.t === 'string') {
    const parsed = parseStrictFiniteNumber(cell.v);
    return parsed !== null && parsed === target;
  }
  return false;
}

/** Matches an Excel criterion (`">10"`, `"<>foo"`, `"*bar*"`, `42`, `TRUE`, `""`) against a cell. */
function makeCriteriaMatcher(criterion: EvalScalar): (cell: EvalScalar) => boolean {
  if (criterion.t === 'empty') return (cell) => cell.t === 'empty' || (cell.t === 'string' && cell.v === '');
  if (criterion.t === 'error') return (cell) => cell.t === 'error' && cell.e === criterion.e;
  if (criterion.t === 'boolean') return (cell) => cell.t === 'boolean' && cell.v === criterion.v;
  if (criterion.t === 'number') {
    return (cell) => cellMatchesNumber(cell, criterion.v);
  }
  const s = criterion.v;
  if (s === '') {
    return (cell) => cell.t === 'empty' || (cell.t === 'string' && cell.v === '');
  }
  const opMatch = /^(<=|>=|<>|=|<|>)(.*)$/.exec(s);
  if (opMatch) {
    const op = opMatch[1]!;
    const rhsRaw = opMatch[2]!;
    const rhsNum = parseStrictFiniteNumber(rhsRaw);
    const rhsBool = rhsRaw.trim().toUpperCase() === 'TRUE' ? true : rhsRaw.trim().toUpperCase() === 'FALSE' ? false : null;
    if (op === '=' || op === '<>') {
      const wantEq = op === '=';
      if (rhsRaw === '') {
        return (cell) => {
          if (cell.t === 'error') return false;
          const isBlank = cell.t === 'empty' || (cell.t === 'string' && cell.v === '');
          return isBlank === wantEq;
        };
      }
      if (rhsNum !== null) {
        return (cell) => {
          if (cell.t === 'error') return false;
          return cellMatchesNumber(cell, rhsNum) === wantEq;
        };
      }
      if (rhsBool !== null) {
        return (cell) => {
          if (cell.t === 'error') return false;
          return (cell.t === 'boolean' && cell.v === rhsBool) === wantEq;
        };
      }
      const wild = hasExcelWildcard(rhsRaw);
      const lower = rhsRaw.toLowerCase();
      return (cell) => {
        if (cell.t === 'error') return false;
        if (cell.t !== 'string') return !wantEq;
        const matched = wild ? matchExcelWildcard(rhsRaw, cell.v) : cell.v.toLowerCase() === lower;
        return matched === wantEq;
      };
    }
    return (cell) => {
      if (cell.t === 'error' || cell.t === 'empty') return false;
      if (rhsNum !== null && cell.t === 'number') {
        if (op === '<') return cell.v < rhsNum;
        if (op === '<=') return cell.v <= rhsNum;
        if (op === '>') return cell.v > rhsNum;
        if (op === '>=') return cell.v >= rhsNum;
      }
      if (rhsNum === null && cell.t === 'string') {
        const la = cell.v.toLowerCase();
        const lb = rhsRaw.toLowerCase();
        const cmp = la === lb ? 0 : la < lb ? -1 : 1;
        if (op === '<') return cmp < 0;
        if (op === '<=') return cmp <= 0;
        if (op === '>') return cmp > 0;
        if (op === '>=') return cmp >= 0;
      }
      return false;
    };
  }
  const wild = hasExcelWildcard(s);
  const lower = s.toLowerCase();
  const asNum = wild ? null : parseStrictFiniteNumber(s);
  return (cell) => {
    if (cell.t === 'error') return false;
    if (asNum !== null && cellMatchesNumber(cell, asNum)) return true;
    if (cell.t === 'string') return wild ? matchExcelWildcard(s, cell.v) : cell.v.toLowerCase() === lower;
    return false;
  };
}

function collectNumbers(args: EvalValue[], rt: EvalRuntime, strictDirect = true): number[] | SheetErrorCode {
  const out: number[] = [];
  for (const arg of args) {
    if (arg.t === 'range') {
      rt.tick(arg.cells.length);
      for (const c of arg.cells) {
        if (c.t === 'error') return c.e;
        if (c.t === 'number') out.push(c.v);
      }
    } else {
      rt.tick(1);
      if (arg.t === 'error') return arg.e;
      if (arg.t === 'empty') continue;
      if (arg.t === 'number') {
        out.push(arg.v);
      } else if (strictDirect) {
        const n = toNumber(arg);
        if (typeof n === 'string') return n;
        out.push(n);
      }
    }
  }
  return out;
}

// A deleted range is a scalar #REF!, distinct from an error inside a valid range.
function isDeletedRange(value: EvalValue | undefined): boolean {
  return value?.t === 'error' && value.e === '#REF!';
}

function asRange(v: EvalValue): EvalRange {
  if (v.t === 'range') return v;
  return { t: 'range', rows: 1, cols: 1, cells: [v], startRow: 0, startCol: 0 };
}

function roundWithMode(value: number, digits: number, mode: 'nearest' | 'up' | 'down'): number {
  const d = Math.trunc(digits);
  const factor = 10 ** Math.abs(d);
  if (!Number.isFinite(factor) || factor === 0) return mode === 'up' && value !== 0 ? Infinity : 0;
  const scaled = d >= 0 ? value * factor : value / factor;
  let rounded: number;
  if (mode === 'up') {
    rounded = scaled >= 0 ? Math.ceil(scaled - 1e-12) : Math.floor(scaled + 1e-12);
  } else if (mode === 'down') {
    rounded = Math.trunc(scaled + (scaled >= 0 ? 1e-12 : -1e-12));
  } else {
    rounded = scaled >= 0 ? Math.floor(scaled + 0.5 + 1e-12) : Math.ceil(scaled - 0.5 - 1e-12);
  }
  return d >= 0 ? rounded / factor : rounded * factor;
}

function shiftMonths(serial: number, months: number, endOfMonth: boolean): number | SheetErrorCode {
  const whole = Math.floor(serial);
  if (whole < MIN_EXCEL_SERIAL) return '#NUM!';
  const dt = excelSerialToUtcDate(whole);
  const mDelta = Math.trunc(months);
  const totalMonths = dt.getUTCFullYear() * 12 + dt.getUTCMonth() + mDelta;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12; // 0-based
  const lastDayOfTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = endOfMonth ? lastDayOfTarget : Math.min(dt.getUTCDate(), lastDayOfTarget);
  const result = ymdToExcelSerial(targetYear, targetMonth + 1, day);
  return result < MIN_EXCEL_SERIAL ? '#NUM!' : result;
}

/** Lazy functions that must short-circuit unevaluated branches. */
export const LAZY_FUNCTIONS = new Set(['IF', 'IFS', 'IFERROR', 'IFNA', 'SWITCH', 'ROW', 'COLUMN']);

export function evalLazyFunction(name: string, argNodes: FormulaAst[], rt: EvalRuntime): EvalScalar {
  rt.tick(1);
  if (name === 'IF') {
    if (argNodes.length < 2 || argNodes.length > 3) return errVal('#VALUE!');
    const cond = toBool(toScalar(rt.evalNode(argNodes[0]!)));
    if (typeof cond === 'string') return errVal(cond);
    if (cond) return toScalar(rt.evalNode(argNodes[1]!));
    return argNodes[2] ? toScalar(rt.evalNode(argNodes[2])) : boolVal(false);
  }
  if (name === 'IFS') {
    if (argNodes.length < 2 || argNodes.length % 2 !== 0) return errVal('#VALUE!');
    for (let i = 0; i < argNodes.length; i += 2) {
      const cond = toBool(toScalar(rt.evalNode(argNodes[i]!)));
      if (typeof cond === 'string') return errVal(cond);
      if (cond) return toScalar(rt.evalNode(argNodes[i + 1]!));
    }
    return errVal('#N/A');
  }
  if (name === 'IFERROR') {
    if (argNodes.length !== 2) return errVal('#VALUE!');
    const primary = toScalar(rt.evalNode(argNodes[0]!));
    return primary.t === 'error' ? toScalar(rt.evalNode(argNodes[1]!)) : primary;
  }
  if (name === 'IFNA') {
    if (argNodes.length !== 2) return errVal('#VALUE!');
    const primary = toScalar(rt.evalNode(argNodes[0]!));
    return primary.t === 'error' && primary.e === '#N/A' ? toScalar(rt.evalNode(argNodes[1]!)) : primary;
  }
  if (name === 'SWITCH') {
    if (argNodes.length < 3) return errVal('#VALUE!');
    const expr = toScalar(rt.evalNode(argNodes[0]!));
    if (expr.t === 'error') return expr;
    let i = 1;
    while (i + 1 < argNodes.length) {
      const candidate = toScalar(rt.evalNode(argNodes[i]!));
      if (candidate.t !== 'error') {
        const cmp = compareScalars(expr, candidate);
        if (cmp === 0) return toScalar(rt.evalNode(argNodes[i + 1]!));
      }
      i += 2;
    }
    return i < argNodes.length ? toScalar(rt.evalNode(argNodes[i]!)) : errVal('#N/A');
  }
  if (name === 'ROW') {
    if (argNodes.length === 0) return numVal(rt.currentRow + 1);
    if (argNodes.length > 1) return errVal('#VALUE!');
    const arg = argNodes[0]!;
    if (arg.type === 'a1_ref' || arg.type === 'stable_ref') {
      const pos = rt.resolveRefPosition(arg);
      return pos ? numVal(pos.row + 1) : errVal('#REF!');
    }
    if (arg.type === 'range') {
      const a = rt.resolveRefPosition(arg.start);
      const b = rt.resolveRefPosition(arg.end);
      return a && b ? numVal(Math.min(a.row, b.row) + 1) : errVal('#REF!');
    }
    const v = rt.evalNode(arg);
    if (v.t === 'range') return numVal(v.startRow + 1);
    if (v.t === 'error') return v;
    return errVal('#VALUE!');
  }
  if (name === 'COLUMN') {
    if (argNodes.length === 0) return numVal(rt.currentCol + 1);
    if (argNodes.length > 1) return errVal('#VALUE!');
    const arg = argNodes[0]!;
    if (arg.type === 'a1_ref' || arg.type === 'stable_ref') {
      const pos = rt.resolveRefPosition(arg);
      return pos ? numVal(pos.col + 1) : errVal('#REF!');
    }
    if (arg.type === 'range') {
      const a = rt.resolveRefPosition(arg.start);
      const b = rt.resolveRefPosition(arg.end);
      return a && b ? numVal(Math.min(a.col, b.col) + 1) : errVal('#REF!');
    }
    const v = rt.evalNode(arg);
    if (v.t === 'range') return numVal(v.startCol + 1);
    if (v.t === 'error') return v;
    return errVal('#VALUE!');
  }
  return errVal('#NAME?');
}

type EagerFn = (args: EvalValue[], rt: EvalRuntime) => EvalScalar;

function getExactAxisIndex(
  cache: WeakMap<EvalRange, ExactAxisIndex> | undefined,
  range: EvalRange,
  length: number,
  stride: number,
): ExactAxisIndex {
  const existing = cache?.get(range);
  if (existing) return existing;
  const nums = new Map<number, number>();
  const strs = new Map<string, number>();
  const bools = new Map<boolean, number>();
  let firstEmpty = -1;
  let firstEmptyLike = -1;
  const cells = range.cells;
  for (let i = 0; i < length; i += 1) {
    const c = cells[i * stride]!;
    if (c.t === 'error') continue;
    if (c.t === 'empty') {
      if (firstEmpty < 0) firstEmpty = i;
      if (firstEmptyLike < 0) firstEmptyLike = i;
    } else if (c.t === 'number') {
      const n = Object.is(c.v, -0) ? 0 : c.v;
      if (!nums.has(n)) nums.set(n, i);
      if (n === 0 && firstEmptyLike < 0) firstEmptyLike = i;
    } else if (c.t === 'string') {
      const lower = c.v.toLowerCase();
      if (!strs.has(lower)) strs.set(lower, i);
      if (c.v === '' && firstEmptyLike < 0) firstEmptyLike = i;
    } else if (c.t === 'boolean') {
      if (!bools.has(c.v)) bools.set(c.v, i);
      if (!c.v && firstEmptyLike < 0) firstEmptyLike = i;
    }
  }
  const built: ExactAxisIndex = { nums, strs, bools, firstEmpty, firstEmptyLike };
  cache?.set(range, built);
  return built;
}

function lookupInExactIndex(idx: ExactAxisIndex, lookup: EvalScalar): number {
  if (lookup.t === 'empty') return idx.firstEmptyLike;
  if (lookup.t === 'number') {
    const n = Object.is(lookup.v, -0) ? 0 : lookup.v;
    const hit = idx.nums.get(n);
    if (n === 0 && idx.firstEmpty >= 0) {
      return hit !== undefined && hit < idx.firstEmpty ? hit : idx.firstEmpty;
    }
    return hit ?? -1;
  }
  if (lookup.t === 'string') {
    const hit = idx.strs.get(lookup.v.toLowerCase());
    if (lookup.v === '' && idx.firstEmpty >= 0) {
      return hit !== undefined && hit < idx.firstEmpty ? hit : idx.firstEmpty;
    }
    return hit ?? -1;
  }
  if (lookup.t === 'boolean') {
    const hit = idx.bools.get(lookup.v);
    if (!lookup.v && idx.firstEmpty >= 0) {
      return hit !== undefined && hit < idx.firstEmpty ? hit : idx.firstEmpty;
    }
    return hit ?? -1;
  }
  return -1;
}

const EAGER_FUNCTIONS: Record<string, EagerFn> = {
  // ---- Math & Arithmetic (15) ----
  SUM(args, rt) {
    let total = 0;
    for (let a = 0; a < args.length; a += 1) {
      const arg = args[a]!;
      if (arg.t === 'range') {
        const cells = arg.cells;
        const len = cells.length;
        rt.tick(len);
        for (let i = 0; i < len; i += 1) {
          const c = cells[i]!;
          if (c.t === 'error') return c;
          if (c.t === 'number') total += c.v;
        }
      } else {
        rt.tick(1);
        if (arg.t === 'error') return arg;
        if (arg.t === 'empty') continue;
        if (arg.t === 'number') total += arg.v;
        else {
          const n = toNumber(arg);
          if (typeof n === 'string') return errVal(n);
          total += n;
        }
      }
    }
    return numVal(total);
  },
  AVERAGE(args, rt) {
    let total = 0;
    let count = 0;
    for (let a = 0; a < args.length; a += 1) {
      const arg = args[a]!;
      if (arg.t === 'range') {
        const cells = arg.cells;
        const len = cells.length;
        rt.tick(len);
        for (let i = 0; i < len; i += 1) {
          const c = cells[i]!;
          if (c.t === 'error') return c;
          if (c.t === 'number') { total += c.v; count += 1; }
        }
      } else {
        rt.tick(1);
        if (arg.t === 'error') return arg;
        if (arg.t === 'empty') continue;
        if (arg.t === 'number') { total += arg.v; count += 1; }
        else {
          const n = toNumber(arg);
          if (typeof n === 'string') return errVal(n);
          total += n;
          count += 1;
        }
      }
    }
    return count === 0 ? errVal('#DIV/0!') : numVal(total / count);
  },
  MIN(args, rt) {
    let m = 0;
    let hasNum = false;
    for (let a = 0; a < args.length; a += 1) {
      const arg = args[a]!;
      if (arg.t === 'range') {
        const cells = arg.cells;
        const len = cells.length;
        rt.tick(len);
        for (let i = 0; i < len; i += 1) {
          const c = cells[i]!;
          if (c.t === 'error') return c;
          if (c.t === 'number' && (!hasNum || c.v < m)) { m = c.v; hasNum = true; }
        }
      } else {
        rt.tick(1);
        if (arg.t === 'error') return arg;
        if (arg.t === 'empty') continue;
        let v: number;
        if (arg.t === 'number') v = arg.v;
        else {
          const n = toNumber(arg);
          if (typeof n === 'string') return errVal(n);
          v = n;
        }
        if (!hasNum || v < m) { m = v; hasNum = true; }
      }
    }
    return numVal(hasNum ? m : 0);
  },
  MAX(args, rt) {
    let m = 0;
    let hasNum = false;
    for (let a = 0; a < args.length; a += 1) {
      const arg = args[a]!;
      if (arg.t === 'range') {
        const cells = arg.cells;
        const len = cells.length;
        rt.tick(len);
        for (let i = 0; i < len; i += 1) {
          const c = cells[i]!;
          if (c.t === 'error') return c;
          if (c.t === 'number' && (!hasNum || c.v > m)) { m = c.v; hasNum = true; }
        }
      } else {
        rt.tick(1);
        if (arg.t === 'error') return arg;
        if (arg.t === 'empty') continue;
        let v: number;
        if (arg.t === 'number') v = arg.v;
        else {
          const n = toNumber(arg);
          if (typeof n === 'string') return errVal(n);
          v = n;
        }
        if (!hasNum || v > m) { m = v; hasNum = true; }
      }
    }
    return numVal(hasNum ? m : 0);
  },
  COUNT(args, rt) {
    let count = 0;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) if (c.t === 'number') count += 1;
      } else {
        rt.tick(1);
        if (arg.t === 'number' || (arg.t === 'string' && typeof toNumber(arg) === 'number') || arg.t === 'boolean') count += 1;
      }
    }
    return numVal(count);
  },
  COUNTA(args, rt) {
    let count = 0;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) if (c.t !== 'empty') count += 1;
      } else {
        rt.tick(1);
        if (arg.t !== 'empty') count += 1;
      }
    }
    return numVal(count);
  },
  COUNTBLANK(args, rt) {
    if (args.length !== 1) return errVal('#VALUE!');
    const r = asRange(args[0]!);
    rt.tick(r.cells.length);
    let count = 0;
    for (const c of r.cells) if (c.t === 'empty' || (c.t === 'string' && c.v === '')) count += 1;
    return numVal(count);
  },
  ROUND(args) {
    if (args.length < 1 || args.length > 2) return errVal('#VALUE!');
    const v = toNumber(toScalar(args[0]!));
    if (typeof v === 'string') return errVal(v);
    const d = args[1] ? toNumber(toScalar(args[1])) : 0;
    if (typeof d === 'string') return errVal(d);
    return numVal(roundWithMode(v, d, 'nearest'));
  },
  ROUNDUP(args) {
    if (args.length < 1 || args.length > 2) return errVal('#VALUE!');
    const v = toNumber(toScalar(args[0]!));
    if (typeof v === 'string') return errVal(v);
    const d = args[1] ? toNumber(toScalar(args[1])) : 0;
    if (typeof d === 'string') return errVal(d);
    return numVal(roundWithMode(v, d, 'up'));
  },
  ROUNDDOWN(args) {
    if (args.length < 1 || args.length > 2) return errVal('#VALUE!');
    const v = toNumber(toScalar(args[0]!));
    if (typeof v === 'string') return errVal(v);
    const d = args[1] ? toNumber(toScalar(args[1])) : 0;
    if (typeof d === 'string') return errVal(d);
    return numVal(roundWithMode(v, d, 'down'));
  },
  ABS(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const v = toNumber(toScalar(args[0]!));
    return typeof v === 'string' ? errVal(v) : numVal(Math.abs(v));
  },
  INT(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const v = toNumber(toScalar(args[0]!));
    return typeof v === 'string' ? errVal(v) : numVal(Math.floor(v));
  },
  MOD(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const n = toNumber(toScalar(args[0]!));
    if (typeof n === 'string') return errVal(n);
    const d = toNumber(toScalar(args[1]!));
    if (typeof d === 'string') return errVal(d);
    if (d === 0) return errVal('#DIV/0!');
    return numVal(n - d * Math.floor(n / d));
  },
  POWER(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const base = toNumber(toScalar(args[0]!));
    if (typeof base === 'string') return errVal(base);
    const exp = toNumber(toScalar(args[1]!));
    if (typeof exp === 'string') return errVal(exp);
    const res = base ** exp;
    return Number.isFinite(res) ? numVal(res) : errVal('#NUM!');
  },
  SQRT(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const n = toNumber(toScalar(args[0]!));
    if (typeof n === 'string') return errVal(n);
    if (n < 0) return errVal('#NUM!');
    return numVal(Math.sqrt(n));
  },

  // ---- Conditional Aggregation (6) ----
  COUNTIF(args, rt) {
    if (args.length !== 2) return errVal('#VALUE!');
    if (isDeletedRange(args[0])) return errVal('#REF!');
    const range = asRange(args[0]!);
    const crit = toScalar(args[1]!);
    const match = makeCriteriaMatcher(crit);
    rt.tick(range.cells.length);
    let count = 0;
    for (const c of range.cells) if (match(c)) count += 1;
    return numVal(count);
  },
  SUMIF(args, rt) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    if (isDeletedRange(args[0]) || isDeletedRange(args[2])) return errVal('#REF!');
    const critRange = asRange(args[0]!);
    const sumRange = args[2] ? asRange(args[2]) : critRange;
    const match = makeCriteriaMatcher(toScalar(args[1]!));
    const len = Math.min(critRange.cells.length, sumRange.cells.length);
    rt.tick(len);
    let total = 0;
    for (let i = 0; i < len; i += 1) {
      if (match(critRange.cells[i]!)) {
        const s = sumRange.cells[i]!;
        if (s.t === 'error') return s;
        if (s.t === 'number') total += s.v;
      }
    }
    return numVal(total);
  },
  AVERAGEIF(args, rt) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    if (isDeletedRange(args[0]) || isDeletedRange(args[2])) return errVal('#REF!');
    const critRange = asRange(args[0]!);
    const avgRange = args[2] ? asRange(args[2]) : critRange;
    const match = makeCriteriaMatcher(toScalar(args[1]!));
    const len = Math.min(critRange.cells.length, avgRange.cells.length);
    rt.tick(len);
    let total = 0;
    let count = 0;
    for (let i = 0; i < len; i += 1) {
      if (match(critRange.cells[i]!)) {
        const s = avgRange.cells[i]!;
        if (s.t === 'error') return s;
        if (s.t === 'number') { total += s.v; count += 1; }
      }
    }
    return count === 0 ? errVal('#DIV/0!') : numVal(total / count);
  },
  COUNTIFS(args, rt) {
    if (args.length < 2 || args.length % 2 !== 0) return errVal('#VALUE!');
    const pairs: Array<{ range: EvalRange; match: (c: EvalScalar) => boolean }> = [];
    const first = asRange(args[0]!);
    for (let i = 0; i < args.length; i += 2) {
      if (isDeletedRange(args[i])) return errVal('#REF!');
      const r = asRange(args[i]!);
      if (r.rows !== first.rows || r.cols !== first.cols) return errVal('#VALUE!');
      pairs.push({ range: r, match: makeCriteriaMatcher(toScalar(args[i + 1]!)) });
    }
    const len = first.cells.length;
    rt.tick(len * pairs.length);
    let count = 0;
    for (let idx = 0; idx < len; idx += 1) {
      if (pairs.every((p) => p.match(p.range.cells[idx]!))) count += 1;
    }
    return numVal(count);
  },
  SUMIFS(args, rt) {
    if (args.length < 3 || args.length % 2 !== 1) return errVal('#VALUE!');
    if (isDeletedRange(args[0])) return errVal('#REF!');
    const sumRange = asRange(args[0]!);
    const pairs: Array<{ range: EvalRange; match: (c: EvalScalar) => boolean }> = [];
    for (let i = 1; i < args.length; i += 2) {
      if (isDeletedRange(args[i])) return errVal('#REF!');
      const r = asRange(args[i]!);
      if (r.rows !== sumRange.rows || r.cols !== sumRange.cols) return errVal('#VALUE!');
      pairs.push({ range: r, match: makeCriteriaMatcher(toScalar(args[i + 1]!)) });
    }
    const len = sumRange.cells.length;
    rt.tick(len * pairs.length);
    let total = 0;
    for (let idx = 0; idx < len; idx += 1) {
      if (pairs.every((p) => p.match(p.range.cells[idx]!))) {
        const s = sumRange.cells[idx]!;
        if (s.t === 'error') return s;
        if (s.t === 'number') total += s.v;
      }
    }
    return numVal(total);
  },
  MEDIAN(args, rt) {
    const nums = collectNumbers(args, rt);
    if (typeof nums === 'string') return errVal(nums);
    if (nums.length === 0) return errVal('#NUM!');
    nums.sort((a, b) => a - b);
    const mid = Math.floor(nums.length / 2);
    return numVal(nums.length % 2 === 1 ? nums[mid]! : (nums[mid - 1]! + nums[mid]!) / 2);
  },

  // ---- Logic (remaining 4; IF/IFS/IFERROR/IFNA/SWITCH are lazy) ----
  AND(args, rt) {
    if (args.length === 0) return errVal('#VALUE!');
    let seen = false;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) {
          if (c.t === 'error') return c;
          if (c.t === 'boolean') { seen = true; if (!c.v) return boolVal(false); }
          else if (c.t === 'number') { seen = true; if (c.v === 0) return boolVal(false); }
        }
      } else {
        rt.tick(1);
        const b = toBool(arg);
        if (typeof b === 'string') return errVal(b);
        seen = true;
        if (!b) return boolVal(false);
      }
    }
    return seen ? boolVal(true) : errVal('#VALUE!');
  },
  OR(args, rt) {
    if (args.length === 0) return errVal('#VALUE!');
    let seen = false;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) {
          if (c.t === 'error') return c;
          if (c.t === 'boolean') { seen = true; if (c.v) return boolVal(true); }
          else if (c.t === 'number') { seen = true; if (c.v !== 0) return boolVal(true); }
        }
      } else {
        rt.tick(1);
        const b = toBool(arg);
        if (typeof b === 'string') return errVal(b);
        seen = true;
        if (b) return boolVal(true);
      }
    }
    return seen ? boolVal(false) : errVal('#VALUE!');
  },
  NOT(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const b = toBool(toScalar(args[0]!));
    return typeof b === 'string' ? errVal(b) : boolVal(!b);
  },
  XOR(args, rt) {
    if (args.length === 0) return errVal('#VALUE!');
    let trues = 0;
    let seen = false;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) {
          if (c.t === 'error') return c;
          if (c.t === 'boolean') { seen = true; if (c.v) trues += 1; }
          else if (c.t === 'number') { seen = true; if (c.v !== 0) trues += 1; }
        }
      } else {
        rt.tick(1);
        const b = toBool(arg);
        if (typeof b === 'string') return errVal(b);
        seen = true;
        if (b) trues += 1;
      }
    }
    return seen ? boolVal(trues % 2 === 1) : errVal('#VALUE!');
  },

  // ---- Lookup & Reference (remaining 5; ROW/COLUMN are lazy) ----
  VLOOKUP(args, rt) {
    if (args.length < 3 || args.length > 4) return errVal('#VALUE!');
    const lookup = toScalar(args[0]!);
    if (lookup.t === 'error') return lookup;
    const table = asRange(args[1]!);
    const colIdxNum = toNumber(toScalar(args[2]!));
    if (typeof colIdxNum === 'string') return errVal(colIdxNum);
    const colIdx = Math.trunc(colIdxNum);
    if (colIdx < 1) return errVal('#VALUE!');
    if (colIdx > table.cols) return errVal('#REF!');
    const approx = args[3] ? toBool(toScalar(args[3])) : true;
    if (typeof approx === 'string') return errVal(approx);

    rt.tick(table.rows);
    if (!approx) {
      const wild = lookup.t === 'string' && hasExcelWildcard(lookup.v);
      if (!wild) {
        const idx = getExactAxisIndex(rt.lookupCache?.vlookup, table, table.rows, table.cols);
        const r = lookupInExactIndex(idx, lookup);
        return r >= 0 ? table.cells[r * table.cols + (colIdx - 1)]! : errVal('#N/A');
      }
      for (let r = 0; r < table.rows; r += 1) {
        const keyCell = table.cells[r * table.cols]!;
        if (keyCell.t === 'error') continue;
        if (keyCell.t === 'string' && matchExcelWildcard(lookup.v, keyCell.v)) {
          return table.cells[r * table.cols + (colIdx - 1)]!;
        }
      }
      return errVal('#N/A');
    }
    let bestRow = -1;
    for (let r = 0; r < table.rows; r += 1) {
      const keyCell = table.cells[r * table.cols]!;
      if (keyCell.t === 'error' || keyCell.t === 'empty') continue;
      if (keyCell.t !== lookup.t) continue;
      const cmp = compareScalars(keyCell, lookup);
      if (typeof cmp === 'number' && cmp <= 0) bestRow = r;
      else if (typeof cmp === 'number' && cmp > 0) break;
    }
    return bestRow >= 0 ? table.cells[bestRow * table.cols + (colIdx - 1)]! : errVal('#N/A');
  },
  HLOOKUP(args, rt) {
    if (args.length < 3 || args.length > 4) return errVal('#VALUE!');
    const lookup = toScalar(args[0]!);
    if (lookup.t === 'error') return lookup;
    const table = asRange(args[1]!);
    const rowIdxNum = toNumber(toScalar(args[2]!));
    if (typeof rowIdxNum === 'string') return errVal(rowIdxNum);
    const rowIdx = Math.trunc(rowIdxNum);
    if (rowIdx < 1) return errVal('#VALUE!');
    if (rowIdx > table.rows) return errVal('#REF!');
    const approx = args[3] ? toBool(toScalar(args[3])) : true;
    if (typeof approx === 'string') return errVal(approx);

    rt.tick(table.cols);
    if (!approx) {
      const wild = lookup.t === 'string' && hasExcelWildcard(lookup.v);
      if (!wild) {
        const idx = getExactAxisIndex(rt.lookupCache?.hlookup, table, table.cols, 1);
        const c = lookupInExactIndex(idx, lookup);
        return c >= 0 ? table.cells[(rowIdx - 1) * table.cols + c]! : errVal('#N/A');
      }
      for (let c = 0; c < table.cols; c += 1) {
        const keyCell = table.cells[c]!;
        if (keyCell.t === 'error') continue;
        if (keyCell.t === 'string' && matchExcelWildcard(lookup.v, keyCell.v)) {
          return table.cells[(rowIdx - 1) * table.cols + c]!;
        }
      }
      return errVal('#N/A');
    }
    let bestCol = -1;
    for (let c = 0; c < table.cols; c += 1) {
      const keyCell = table.cells[c]!;
      if (keyCell.t === 'error' || keyCell.t === 'empty') continue;
      if (keyCell.t !== lookup.t) continue;
      const cmp = compareScalars(keyCell, lookup);
      if (typeof cmp === 'number' && cmp <= 0) bestCol = c;
      else if (typeof cmp === 'number' && cmp > 0) break;
    }
    return bestCol >= 0 ? table.cells[(rowIdx - 1) * table.cols + bestCol]! : errVal('#N/A');
  },
  XLOOKUP(args, rt) {
    if (args.length < 3 || args.length > 6) return errVal('#VALUE!');
    const lookup = toScalar(args[0]!);
    if (lookup.t === 'error') return lookup;
    const lookupArr = asRange(args[1]!);
    const returnArr = asRange(args[2]!);
    const notFound = args[3] ? toScalar(args[3]) : errVal('#N/A');
    const matchModeRaw = args[4] ? toScalar(args[4]) : EMPTY_VAL;
    const matchMode = matchModeRaw.t === 'empty' || (matchModeRaw.t === 'string' && matchModeRaw.v === '') ? 0 : toNumber(matchModeRaw);
    if (typeof matchMode === 'string') return errVal(matchMode);
    const searchModeRaw = args[5] ? toScalar(args[5]) : EMPTY_VAL;
    const searchMode = searchModeRaw.t === 'empty' || (searchModeRaw.t === 'string' && searchModeRaw.v === '') ? 1 : toNumber(searchModeRaw);
    if (typeof searchMode === 'string') return errVal(searchMode);

    if (lookupArr.cells.length !== returnArr.cells.length) return errVal('#VALUE!');
    const len = lookupArr.cells.length;
    rt.tick(len);
    const reverse = searchMode === -1;

    let bestIdx = -1;
    let bestDelta = Infinity;
    for (let step = 0; step < len; step += 1) {
      const i = reverse ? len - 1 - step : step;
      const cell = lookupArr.cells[i]!;
      if (cell.t === 'error') continue;
      if (matchMode === 2 && lookup.t === 'string' && cell.t === 'string') {
        if (matchExcelWildcard(lookup.v, cell.v)) return returnArr.cells[i]!;
      } else {
        const cmp = compareScalars(cell, lookup);
        if (cmp === 0) return returnArr.cells[i]!;
        if (matchMode === -1 && typeof cmp === 'number' && cmp < 0 && cell.t === 'number' && lookup.t === 'number') {
          const delta = lookup.v - cell.v;
          if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
        } else if (matchMode === 1 && typeof cmp === 'number' && cmp > 0 && cell.t === 'number' && lookup.t === 'number') {
          const delta = cell.v - lookup.v;
          if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
        }
      }
    }
    return bestIdx >= 0 ? returnArr.cells[bestIdx]! : notFound;
  },
  INDEX(args) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    const range = asRange(args[0]!);
    const rNum = toNumber(toScalar(args[1]!));
    if (typeof rNum === 'string') return errVal(rNum);
    const cNum = args[2] ? toNumber(toScalar(args[2])) : 1;
    if (typeof cNum === 'string') return errVal(cNum);
    const r = Math.trunc(rNum);
    const c = Math.trunc(cNum);
    if (r < 1 || c < 1 || r > range.rows || c > range.cols) return errVal('#REF!');
    return range.cells[(r - 1) * range.cols + (c - 1)]!;
  },
  MATCH(args, rt) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    const lookup = toScalar(args[0]!);
    if (lookup.t === 'error') return lookup;
    const range = asRange(args[1]!);
    if (range.rows > 1 && range.cols > 1) return errVal('#N/A');
    const matchTypeNum = args[2] ? toNumber(toScalar(args[2])) : 1;
    if (typeof matchTypeNum === 'string') return errVal(matchTypeNum);
    const matchType = Math.trunc(matchTypeNum);

    rt.tick(range.cells.length);
    if (matchType === 0) {
      const wild = lookup.t === 'string' && hasExcelWildcard(lookup.v);
      if (!wild) {
        const idx = getExactAxisIndex(rt.lookupCache?.match, range, range.cells.length, 1);
        const hit = lookupInExactIndex(idx, lookup);
        return hit >= 0 ? numVal(hit + 1) : errVal('#N/A');
      }
      for (let i = 0; i < range.cells.length; i += 1) {
        const c = range.cells[i]!;
        if (c.t === 'error') continue;
        if (c.t === 'string' && matchExcelWildcard(lookup.v, c.v)) return numVal(i + 1);
      }
      return errVal('#N/A');
    }
    let best = -1;
    for (let i = 0; i < range.cells.length; i += 1) {
      const c = range.cells[i]!;
      if (c.t === 'error' || c.t === 'empty' || c.t !== lookup.t) continue;
      const cmp = compareScalars(c, lookup);
      if (typeof cmp !== 'number') continue;
      if (matchType > 0) {
        if (cmp <= 0) best = i; else break;
      } else {
        if (cmp >= 0) best = i; else break;
      }
    }
    return best >= 0 ? numVal(best + 1) : errVal('#N/A');
  },

  // ---- Text (15) ----
  CONCAT(args, rt) {
    const parts: string[] = [];
    let totalLen = 0;
    for (const arg of args) {
      if (arg.t === 'range') {
        rt.tick(arg.cells.length);
        for (const c of arg.cells) {
          if (c.t === 'error') return c;
          const s = toStringVal(c) as string;
          if (totalLen + s.length > MAX_FORMULA_STRING_CHARS) return errVal('#LIMIT!');
          totalLen += s.length;
          parts.push(s);
        }
      } else {
        rt.tick(1);
        if (arg.t === 'error') return arg;
        const s = toStringVal(arg) as string;
        if (totalLen + s.length > MAX_FORMULA_STRING_CHARS) return errVal('#LIMIT!');
        totalLen += s.length;
        parts.push(s);
      }
    }
    return strVal(parts.join(''));
  },
  CONCATENATE(args, rt) {
    return EAGER_FUNCTIONS.CONCAT!(args, rt);
  },
  TEXTJOIN(args, rt) {
    if (args.length < 3) return errVal('#VALUE!');
    const delimScalar = toScalar(args[0]!);
    if (delimScalar.t === 'error') return delimScalar;
    const delim = toStringVal(delimScalar) as string;
    const ignoreEmpty = toBool(toScalar(args[1]!));
    if (typeof ignoreEmpty === 'string') return errVal(ignoreEmpty);
    const parts: string[] = [];
    let totalLen = 0;
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i]!;
      const list = arg.t === 'range' ? arg.cells : [arg];
      rt.tick(list.length);
      for (const c of list) {
        if (c.t === 'error') return c;
        const s = toStringVal(c) as string;
        if (ignoreEmpty && s === '') continue;
        const added = (parts.length > 0 ? delim.length : 0) + s.length;
        if (totalLen + added > MAX_FORMULA_STRING_CHARS) return errVal('#LIMIT!');
        totalLen += added;
        parts.push(s);
      }
    }
    return strVal(parts.join(delim));
  },
  LEFT(args) {
    if (args.length < 1 || args.length > 2) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    const text = toStringVal(s0) as string;
    const n = args[1] ? toNumber(toScalar(args[1])) : 1;
    if (typeof n === 'string') return errVal(n);
    if (n < 0) return errVal('#VALUE!');
    return strVal(text.slice(0, Math.trunc(n)));
  },
  RIGHT(args) {
    if (args.length < 1 || args.length > 2) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    const text = toStringVal(s0) as string;
    const n = args[1] ? toNumber(toScalar(args[1])) : 1;
    if (typeof n === 'string') return errVal(n);
    if (n < 0) return errVal('#VALUE!');
    const count = Math.trunc(n);
    return strVal(count === 0 ? '' : text.slice(-count));
  },
  MID(args) {
    if (args.length !== 3) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    const text = toStringVal(s0) as string;
    const start = toNumber(toScalar(args[1]!));
    if (typeof start === 'string') return errVal(start);
    const count = toNumber(toScalar(args[2]!));
    if (typeof count === 'string') return errVal(count);
    if (start < 1 || count < 0) return errVal('#VALUE!');
    const s = Math.trunc(start) - 1;
    return strVal(text.slice(s, s + Math.trunc(count)));
  },
  LEN(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    return numVal((toStringVal(s0) as string).length);
  },
  TRIM(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    return strVal((toStringVal(s0) as string).trim().replace(/ +/g, ' '));
  },
  LOWER(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    return strVal((toStringVal(s0) as string).toLowerCase());
  },
  UPPER(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!);
    if (s0.t === 'error') return s0;
    return strVal((toStringVal(s0) as string).toUpperCase());
  },
  SUBSTITUTE(args, rt) {
    if (args.length < 3 || args.length > 4) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!); if (s0.t === 'error') return s0;
    const s1 = toScalar(args[1]!); if (s1.t === 'error') return s1;
    const s2 = toScalar(args[2]!); if (s2.t === 'error') return s2;
    const text = toStringVal(s0) as string;
    const oldText = toStringVal(s1) as string;
    const newText = toStringVal(s2) as string;
    if (oldText === '') return strVal(text);
    if (args[3]) {
      const inst = toNumber(toScalar(args[3]));
      if (typeof inst === 'string') return errVal(inst);
      const n = Math.trunc(inst);
      if (n < 1) return errVal('#VALUE!');
      let idx = -1;
      let from = 0;
      for (let k = 0; k < n; k += 1) {
        rt.tick(1);
        idx = text.indexOf(oldText, from);
        if (idx < 0) return strVal(text);
        from = idx + oldText.length;
      }
      if (text.length - oldText.length + newText.length > MAX_FORMULA_STRING_CHARS) {
        return errVal('#LIMIT!');
      }
      return strVal(text.slice(0, idx) + newText + text.slice(idx + oldText.length));
    }
    const parts: string[] = [];
    let from = 0;
    let totalLen = 0;
    for (;;) {
      const idx = text.indexOf(oldText, from);
      if (idx < 0) {
        const tailLen = text.length - from;
        if (totalLen + tailLen > MAX_FORMULA_STRING_CHARS) return errVal('#LIMIT!');
        parts.push(text.slice(from));
        break;
      }
      rt.tick(1);
      const chunkLen = idx - from;
      if (totalLen + chunkLen + newText.length > MAX_FORMULA_STRING_CHARS) {
        return errVal('#LIMIT!');
      }
      parts.push(text.slice(from, idx), newText);
      totalLen += chunkLen + newText.length;
      from = idx + oldText.length;
    }
    return strVal(parts.join(''));
  },
  FIND(args) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!); if (s0.t === 'error') return s0;
    const s1 = toScalar(args[1]!); if (s1.t === 'error') return s1;
    const needle = toStringVal(s0) as string;
    const haystack = toStringVal(s1) as string;
    const start = args[2] ? toNumber(toScalar(args[2])) : 1;
    if (typeof start === 'string') return errVal(start);
    const s = Math.trunc(start);
    if (s < 1 || s > haystack.length + 1) return errVal('#VALUE!');
    const idx = haystack.indexOf(needle, s - 1);
    return idx < 0 ? errVal('#VALUE!') : numVal(idx + 1);
  },
  SEARCH(args, rt) {
    if (args.length < 2 || args.length > 3) return errVal('#VALUE!');
    const s0 = toScalar(args[0]!); if (s0.t === 'error') return s0;
    const s1 = toScalar(args[1]!); if (s1.t === 'error') return s1;
    const needle = (toStringVal(s0) as string).toLowerCase();
    const haystack = (toStringVal(s1) as string).toLowerCase();
    const start = args[2] ? toNumber(toScalar(args[2])) : 1;
    if (typeof start === 'string') return errVal(start);
    const s = Math.trunc(start);
    if (s < 1 || s > haystack.length + 1) return errVal('#VALUE!');
    if (!hasExcelWildcard(needle)) {
      const idx = haystack.indexOf(needle, s - 1);
      return idx < 0 ? errVal('#VALUE!') : numVal(idx + 1);
    }
    const idx = findExcelWildcardIndex(needle, haystack, s - 1, (steps) => rt.tick(steps));
    return idx < 0 ? errVal('#VALUE!') : numVal(idx + 1);
  },
  VALUE(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const s = toScalar(args[0]!);
    if (s.t === 'error') return s;
    if (s.t === 'string') {
      const trimmed = s.v.trim();
      const cleaned = trimmed.replace(/^([$€£₹¥]|CA\$|A\$)/, '').replace(/,/g, '');
      if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/.test(cleaned)) {
        const n = Number(cleaned.slice(0, -1)) / 100;
        return Number.isFinite(n) ? numVal(n) : errVal('#NUM!');
      }
      if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?[0-9]+)?$/.test(cleaned)) {
        const n = Number(cleaned);
        return Number.isFinite(n) ? numVal(n) : errVal('#NUM!');
      }
    }
    const n = toNumber(s);
    return typeof n === 'string' ? errVal(n) : numVal(n);
  },
  TEXT(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const v = toScalar(args[0]!); if (v.t === 'error') return v;
    const f = toScalar(args[1]!); if (f.t === 'error') return f;
    const fmt = (toStringVal(f) as string).trim();
    if (!fmt) return errVal('#VALUE!');
    const upper = fmt.toUpperCase();
    const isDateMask = upper === 'YYYY-MM-DD' || upper === 'MM/DD/YYYY' || upper === 'DD/MM/YYYY'
      || upper === 'MMM D, YYYY' || upper === 'YYYY' || upper === 'MM' || upper === 'DD' || upper === 'MMM';
    const pctMatch = !isDateMask ? /^([#0,]*[0#])(?:\.([0#]+))?%$/.exec(fmt) : null;
    const numMatch = !isDateMask && !pctMatch ? /^(?:([$€£₹¥]|CA\$|A\$))?([#0,]*[0#])(?:\.([0#]+))?$/.exec(fmt) : null;
    if (!isDateMask && !pctMatch && !numMatch) {
      return errVal('#VALUE!');
    }
    const num = toNumber(v);
    if (typeof num === 'string') return strVal(toStringVal(v) as string);
    if (isDateMask) {
      const whole = Math.floor(num);
      if (whole < MIN_EXCEL_SERIAL) return errVal('#NUM!');
      if (upper === 'YYYY-MM-DD') return strVal(formatExcelDate(whole, 'YYYY-MM-DD'));
      if (upper === 'MM/DD/YYYY') return strVal(formatExcelDate(whole, 'MM/DD/YYYY'));
      if (upper === 'MMM D, YYYY') return strVal(formatExcelDate(whole, 'MMM D, YYYY'));
      const d = excelSerialToUtcDate(whole);
      const y = String(d.getUTCFullYear());
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const mmm = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]!;
      if (upper === 'DD/MM/YYYY') return strVal(`${dd}/${mm}/${y}`);
      if (upper === 'YYYY') return strVal(y);
      if (upper === 'MM') return strVal(mm);
      if (upper === 'DD') return strVal(dd);
      return strVal(mmm);
    }
    if (pctMatch) {
      const thousands = pctMatch[1]!.includes(',');
      const decimals = pctMatch[2]?.length ?? 0;
      return strVal(`${formatNumberValue(num * 100, { decimals, thousands })}%`);
    }
    const sym = numMatch![1];
    const currency = sym === '$' ? 'USD'
      : sym === '€' ? 'EUR'
      : sym === '£' ? 'GBP'
      : sym === '₹' ? 'INR'
      : sym === '¥' ? 'JPY'
      : sym === 'CA$' ? 'CAD'
      : sym === 'A$' ? 'AUD'
      : undefined;
    const thousands = numMatch![2]!.includes(',');
    const decimals = numMatch![3]?.length ?? 0;
    return strVal(formatNumberValue(num, { currency, decimals, thousands }));
  },

  // ---- Date & Time (9) ----
  TODAY(args, rt) {
    if (args.length !== 0) return errVal('#VALUE!');
    rt.markVolatile();
    return numVal(dateToExcelSerial(rt.now, false));
  },
  NOW(args, rt) {
    if (args.length !== 0) return errVal('#VALUE!');
    rt.markVolatile();
    return numVal(dateToExcelSerial(rt.now, true));
  },
  DATE(args) {
    if (args.length !== 3) return errVal('#VALUE!');
    const y = toNumber(toScalar(args[0]!)); if (typeof y === 'string') return errVal(y);
    const m = toNumber(toScalar(args[1]!)); if (typeof m === 'string') return errVal(m);
    const d = toNumber(toScalar(args[2]!)); if (typeof d === 'string') return errVal(d);
    const rawYear = Math.trunc(y);
    if (rawYear < 0 || rawYear >= 10000) return errVal('#NUM!');
    const year = rawYear < 1900 ? rawYear + 1900 : rawYear;
    const serial = ymdToExcelSerial(year, Math.trunc(m), Math.trunc(d));
    return serial < MIN_EXCEL_SERIAL ? errVal('#NUM!') : numVal(serial);
  },
  YEAR(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const n = toNumber(toScalar(args[0]!)); if (typeof n === 'string') return errVal(n);
    const whole = Math.floor(n);
    if (whole < MIN_EXCEL_SERIAL) return errVal('#NUM!');
    return numVal(excelSerialToUtcDate(whole).getUTCFullYear());
  },
  MONTH(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const n = toNumber(toScalar(args[0]!)); if (typeof n === 'string') return errVal(n);
    const whole = Math.floor(n);
    if (whole < MIN_EXCEL_SERIAL) return errVal('#NUM!');
    return numVal(excelSerialToUtcDate(whole).getUTCMonth() + 1);
  },
  DAY(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const n = toNumber(toScalar(args[0]!)); if (typeof n === 'string') return errVal(n);
    const whole = Math.floor(n);
    if (whole < MIN_EXCEL_SERIAL) return errVal('#NUM!');
    return numVal(excelSerialToUtcDate(whole).getUTCDate());
  },
  DAYS(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const endD = toNumber(toScalar(args[0]!)); if (typeof endD === 'string') return errVal(endD);
    const startD = toNumber(toScalar(args[1]!)); if (typeof startD === 'string') return errVal(startD);
    const endWhole = Math.floor(endD);
    const startWhole = Math.floor(startD);
    if (endWhole < MIN_EXCEL_SERIAL || startWhole < MIN_EXCEL_SERIAL) return errVal('#NUM!');
    return numVal(endWhole - startWhole);
  },
  EDATE(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const start = toNumber(toScalar(args[0]!)); if (typeof start === 'string') return errVal(start);
    const months = toNumber(toScalar(args[1]!)); if (typeof months === 'string') return errVal(months);
    const res = shiftMonths(start, months, false);
    return typeof res === 'string' ? errVal(res) : numVal(res);
  },
  EOMONTH(args) {
    if (args.length !== 2) return errVal('#VALUE!');
    const start = toNumber(toScalar(args[0]!)); if (typeof start === 'string') return errVal(start);
    const months = toNumber(toScalar(args[1]!)); if (typeof months === 'string') return errVal(months);
    const res = shiftMonths(start, months, true);
    return typeof res === 'string' ? errVal(res) : numVal(res);
  },

  // ---- Information (5) ----
  ISBLANK(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    return boolVal(toScalar(args[0]!).t === 'empty');
  },
  ISNUMBER(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    return boolVal(toScalar(args[0]!).t === 'number');
  },
  ISTEXT(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    return boolVal(toScalar(args[0]!).t === 'string');
  },
  ISERROR(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    return boolVal(toScalar(args[0]!).t === 'error');
  },
  ISNA(args) {
    if (args.length !== 1) return errVal('#VALUE!');
    const v = toScalar(args[0]!);
    return boolVal(v.t === 'error' && v.e === '#N/A');
  },
};

export const SUPPORTED_FUNCTION_NAMES: readonly string[] = Object.freeze([
  ...LAZY_FUNCTIONS,
  ...Object.keys(EAGER_FUNCTIONS),
].sort());

export function evalEagerFunction(name: string, args: EvalValue[], rt: EvalRuntime): EvalScalar {
  const fn = Object.hasOwn(EAGER_FUNCTIONS, name) ? EAGER_FUNCTIONS[name] : undefined;
  if (!fn) return errVal('#NAME?');
  rt.tick(1);
  return fn(args, rt);
}
