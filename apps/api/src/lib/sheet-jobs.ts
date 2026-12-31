// The heavy work on a spreadsheet, as pure functions: read its state, calculate
// it, sort it, read a file into it, write it as a file. No database and no
// access checks here. A small sheet runs in the caller's thread, a large one in
// a worker (sheet-worker.ts), with the same functions and so the same results.
import * as Y from 'yjs';
import {
  applySnapshotToYDoc,
  cellKey,
  CsvLimitError,
  csvToSheetSnapshot,
  createEmptySheetComputed,
  evaluateSheet,
  generateColId,
  generateRowId,
  pinnedRowCount,
  planRowSort,
  removeNullCharacters,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  SheetValidationError,
  sheetToCsv,
  sheetToYDoc,
  snapshotToYDoc,
  validateSheetSnapshot,
  yDocToSnapshot,
  type CellRawValue,
  type EvaluateOptions,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { deriveSpreadsheetContent, projectSheetSearchText } from '../collab/format-adapter.js';
import { encodedStateBytes, withinSizeCap } from '../collab/limits.js';
import { markSizeWarning } from '../collab/size-warning.js';
import { sheetToXlsx } from './sheet-xlsx-export.js';
import { previewXlsx, tabToSnapshot, type XlsxPreview } from './sheet-xlsx-import.js';
import { readXlsxTab, XlsxError } from './xlsx-reader.js';

/** What a person is told; the caller turns it into its own refusal (lib/sheets.ts). */
export class SheetJobRefusal extends Error {
  constructor(readonly status: 400 | 409 | 413, readonly code: string, message: string) {
    super(message);
    this.name = 'SheetJobRefusal';
  }
}

/** The stored state can't be read as a sheet. */
export class SheetUnreadable extends Error {}

/** The sheet needs more steps than the caller's thread gives it: run the job in a worker. */
export class SheetNeedsWorker extends Error {}

/** One calculation's limits. */
export type SheetJobLimits = Pick<EvaluateOptions, 'maxSteps' | 'maxDurationMs' | 'timeZone'> & { inline: boolean };
/** A few milliseconds of formulas; a sheet with more goes to a worker. */
export const INLINE_LIMITS: SheetJobLimits = { maxSteps: 25_000, maxDurationMs: SHEET_LIMITS.maxServerEvalMs, inline: true };
/** The limit that decides is the one in steps, so a slow machine gives the same values; the time is a last resort. */
export const WORKER_LIMITS: SheetJobLimits = { maxSteps: SHEET_LIMITS.maxEvalSteps, maxDurationMs: 60_000, inline: false };

/** A sheet as it is stored: its live state, or the snapshot of one never opened, with its stored values. */
export type SheetSource = { state: Uint8Array } | { snapshotJson: string; computedJson?: string | null };

export type CsvFile = { type: 'csv'; csv: string; delimiter?: ',' | ';' | '\t'; hasHeader: boolean; importFormulas: boolean };
export type XlsxFile = { type: 'xlsx'; bytes: Uint8Array; hasHeader: boolean };
export type ImportMode = 'replace' | 'append';
export type ImportFormat = 'CSV' | 'Excel';

/** `timeZone`: the workspace's, for TODAY() and NOW(). */
export type SheetJob = { timeZone?: string } & (
  | { kind: 'sort'; source: SheetSource; colId: string; direction: 'asc' | 'desc'; preserveHeaderRow?: boolean; expectedState?: string }
  | { kind: 'import'; source: SheetSource; file: CsvFile | XlsxFile; mode: ImportMode }
  | { kind: 'create'; file: CsvFile }
  | { kind: 'preview'; bytes: Uint8Array }
  | { kind: 'export'; source: SheetSource; format: ImportFormat; title: string; strictNeutralize?: boolean }
  | { kind: 'values'; source: SheetSource }
);

/** A change to a sheet, complete with everything a store writes. It fits only the state it was made from. */
export type PreparedSheetChange = {
  /** Y.encodeSnapshot of the state it was made from. */
  base: Uint8Array;
  /** The change, and the state after it. */
  delta: Uint8Array;
  state: Uint8Array;
  beforeJson: string;
  snapshotJson: string;
  computedJson: string;
  text: string;
};
export type SheetSize = { rowCount: number; colCount: number; populatedCellCount: number };
export type NewSheet = SheetSize & { snapshotJson: string; computedJson: string; text: string; sizeBytes: number };
export type SheetValues = { computed: SheetComputedV1; text: string };

export type SheetJobResults = {
  sort: { change: PreparedSheetChange; rowCount: number };
  /** `change` is null when the sheet to change can't be read; the imported one can still replace it. */
  import: { change: PreparedSheetChange | null; size: SheetSize | null; importedJson: string };
  create: NewSheet;
  preview: XlsxPreview;
  export: { body: string | Uint8Array };
  values: SheetValues;
};

// ---------------------------------------------------------------------------
// Reading and calculating

/** `asStored` sees the state exactly as it is stored, before U+0000 is taken out of it. */
function openSource(source: SheetSource, asStored?: (doc: Y.Doc) => void): { doc: Y.Doc; snapshot: SheetSnapshotV1 } {
  try {
    let doc: Y.Doc;
    if ('state' in source) {
      doc = new Y.Doc();
      Y.applyUpdate(doc, source.state);
    } else {
      doc = snapshotToYDoc(JSON.parse(source.snapshotJson) as SheetSnapshotV1);
    }
    asStored?.(doc);
    removeNullCharacters(doc);
    return { doc, snapshot: yDocToSnapshot(doc) };
  } catch {
    throw new SheetUnreadable();
  }
}

/** Throws SheetNeedsWorker for a calculation the caller's thread cut off. */
function finished<T extends { incomplete?: SheetComputedV1['incomplete'] }>(computed: T, limits: SheetJobLimits): T {
  if (computed.incomplete && limits.inline) throw new SheetNeedsWorker();
  return computed;
}

/** Stored values say '#LIMIT!' both for a cell a cut-off calculation left out and for a formula's own result. */
export const mayBeCutOff = (computed: SheetComputedV1) => computed.incomplete !== undefined
  || Object.values(computed.values).some((value) => value.t === 'error' && value.e === '#LIMIT!');

function readSheet(source: SheetSource, limits: SheetJobLimits): { snapshot: SheetSnapshotV1; computed: SheetComputedV1 } {
  let snapshot: SheetSnapshotV1;
  if ('state' in source) {
    const opened = openSource(source);
    snapshot = opened.snapshot;
    opened.doc.destroy();
  } else {
    snapshot = JSON.parse(source.snapshotJson) as SheetSnapshotV1;
    const stored = source.computedJson ? JSON.parse(source.computedJson) as SheetComputedV1 : null;
    if (stored?.formatVersion === 1 && !stored.hasVolatile && !mayBeCutOff(stored)) return { snapshot, computed: stored };
  }
  return { snapshot, computed: finished(evaluateSheet(snapshot, limits), limits) };
}

// ---------------------------------------------------------------------------
// Changing a sheet

/** `expected_state` longer than this is not read (a fingerprint of a sheet at its size caps is far smaller). */
export const SHEET_SORT_STATE_MAX_CHARS = 1_000_000;

/**
 * Whether `ydoc` is exactly the sheet state a sorter's fingerprint names:
 * `expectedState` is base64 of `Y.encodeSnapshot(Y.snapshot(doc))` taken on
 * the sorter's own copy (its state vector plus its deletions, so a cell
 * someone cleared counts as a change too). Anything that doesn't decode is
 * simply not this state.
 */
function sheetStateMatches(ydoc: Y.Doc, expectedState: string): boolean {
  if (expectedState.length > SHEET_SORT_STATE_MAX_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(expectedState)) return false;
  try {
    return Y.equalSnapshots(Y.snapshot(ydoc), Y.decodeSnapshot(new Uint8Array(Buffer.from(expectedState, 'base64'))));
  } catch {
    return false;
  }
}

/** Makes `change` on a copy of the sheet, with the checks and the size cap of the document writer (collab/server.ts, changeInTx). */
function prepareChange(
  source: SheetSource,
  limits: SheetJobLimits,
  change: (doc: Y.Doc, before: SheetSnapshotV1) => { precomputed?: SheetComputedV1; snapshot?: SheetSnapshotV1 } | void,
  expectedState?: string,
): PreparedSheetChange {
  let expected = true;
  let base!: Uint8Array;
  let vector!: Uint8Array;
  const { doc, snapshot: before } = openSource(source, (stored) => {
    expected = expectedState === undefined || sheetStateMatches(stored, expectedState);
    base = Y.encodeSnapshot(Y.snapshot(stored));
    vector = Y.encodeStateVector(stored);
  });
  if (!expected) throw new SheetJobRefusal(409, 'REVISION_CHANGED', '');
  markSizeWarning(doc, encodedStateBytes(doc));
  const beforeBytes = encodedStateBytes(doc);
  const hint = change(doc, before);
  let derived: ReturnType<typeof deriveSpreadsheetContent>;
  try {
    if (hint?.precomputed && hint.snapshot) {
      derived = {
        kind: 'spreadsheet',
        snapshot: hint.snapshot,
        computed: hint.precomputed,
        text: projectSheetSearchText(hint.snapshot, hint.precomputed),
        shellJson: undefined as never,
      };
    } else {
      derived = deriveSpreadsheetContent(doc, limits);
    }
  } catch (error) {
    if (error instanceof SheetValidationError && /^(CELL|ROW|COL)_LIMIT_EXCEEDED$/.test(error.code)) throw new SheetJobRefusal(413, 'TOO_LARGE', '');
    throw new SheetJobRefusal(409, 'INVALID_CONTENT', '');
  }
  finished(derived.computed, limits);
  markSizeWarning(doc, encodedStateBytes(doc));
  const state = Y.encodeStateAsUpdate(doc);
  if (!withinSizeCap(beforeBytes, state.byteLength)) throw new SheetJobRefusal(413, 'TOO_LARGE', '');
  const delta = Y.encodeStateAsUpdate(doc, vector);
  doc.destroy();
  return {
    base, delta, state, text: derived.text,
    beforeJson: JSON.stringify(before), snapshotJson: JSON.stringify(derived.snapshot), computedJson: JSON.stringify(derived.computed),
  };
}

export const SORT_INCOMPLETE_MESSAGE = 'Deft could not finish calculating this sheet, so nothing was sorted. Use fewer formulas or smaller ranges, then try again.';

function hasAnyFormula(snapshot: SheetSnapshotV1): boolean {
  for (const key in snapshot.cells) {
    if (!Object.hasOwn(snapshot.cells, key)) continue;
    const val = snapshot.cells[key];
    if (typeof val === 'string' && val.startsWith('=')) return true;
  }
  return false;
}

function sortJob(job: Extract<SheetJob, { kind: 'sort' }>, limits: SheetJobLimits): SheetJobResults['sort'] {
  let rowCount = 0;
  const change = prepareChange(job.source, limits, (doc, snapshot) => {
    if (!snapshot.cols.includes(job.colId)) throw new SheetJobRefusal(400, 'COLUMN_NOT_FOUND', 'Column not found');
    const computed = finished(evaluateSheet(snapshot, limits), limits);
    // The formulas a cut-off calculation did not reach have no value to sort by.
    if (computed.incomplete) throw new SheetJobRefusal(400, 'CALCULATION_INCOMPLETE', SORT_INCOMPLETE_MESSAGE);
    const pinnedCount = pinnedRowCount(snapshot, job.preserveHeaderRow);
    const plan = planRowSort({ snapshot, values: computed.values, colId: job.colId, direction: job.direction, pinnedCount });
    rowCount = plan.rows.length;
    const updateKeys = Object.keys(plan.formulaUpdates);
    doc.transact(() => {
      const yRows = doc.getArray<string>(SHEET_YDOC_KEYS.rows);
      if (yRows.length > 0) yRows.delete(0, yRows.length);
      if (plan.rows.length > 0) yRows.push(plan.rows);
      const yCells = doc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
      for (const key of updateKeys) yCells.set(key, plan.formulaUpdates[key]!);
    });
    if (updateKeys.length === 0 && !hasAnyFormula(snapshot)) {
      return { precomputed: computed, snapshot: { ...snapshot, rows: plan.rows } };
    }
  }, job.expectedState);
  return { change, rowCount };
}

async function readFile(file: CsvFile | XlsxFile, signal?: AbortSignal): Promise<SheetSnapshotV1> {
  if (file.type === 'xlsx') return tabToSnapshot(await readXlsxTab(file.bytes, signal), file.hasHeader);
  return csvToSheetSnapshot(file.csv, { delimiter: file.delimiter, hasHeader: file.hasHeader, importFormulas: file.importFormulas });
}

/** Puts an imported sheet in the place of the one in `ydoc`, or below it. Throws SheetJobRefusal when it does not fit. */
export function applyImportedSheet(ydoc: Y.Doc, imported: SheetSnapshotV1, mode: ImportMode, format: ImportFormat, currentSnapshot?: SheetSnapshotV1): SheetSize {
  if (mode === 'replace') {
    applySnapshotToYDoc(ydoc, imported);
    return { rowCount: imported.rows.length, colCount: imported.cols.length, populatedCellCount: Object.keys(imported.cells).length };
  }

  const tooLarge = (what: string) => new SheetJobRefusal(400, 'SHEET_LIMIT_EXCEEDED', `Appending ${format} exceeds ${what}`);
  // Append mode: preserve existing rows/cols and append imported rows fail-closed.
  const current = currentSnapshot ?? yDocToSnapshot(ydoc);
  const nextCols = [...current.cols];
  const existingColSet = new Set(nextCols);
  const nextColMeta = { ...current.colMeta };
  while (nextCols.length < imported.cols.length) {
    if (nextCols.length >= SHEET_LIMITS.maxCols) {
      throw tooLarge(`${SHEET_LIMITS.maxCols} columns`);
    }
    const newColId = generateColId(existingColSet);
    existingColSet.add(newColId);
    nextCols.push(newColId);
    const srcColId = imported.cols[nextCols.length - 1]!;
    nextColMeta[newColId] = imported.colMeta[srcColId]!;
  }

  if (current.rows.length + imported.rows.length > SHEET_LIMITS.maxRows) {
    throw tooLarge(`${SHEET_LIMITS.maxRows} rows`);
  }

  const existingRowSet = new Set(current.rows);
  const addedRowIds: string[] = [];
  const rowIdMap = new Map<string, string>();
  for (const srcRowId of imported.rows) {
    const newRowId = generateRowId(existingRowSet);
    existingRowSet.add(newRowId);
    addedRowIds.push(newRowId);
    rowIdMap.set(srcRowId, newRowId);
  }

  const colIdMap = new Map<string, string>();
  for (let c = 0; c < imported.cols.length; c += 1) {
    colIdMap.set(imported.cols[c]!, nextCols[c]!);
  }

  const existingPopulated = Object.keys(current.cells).length;
  const importedEntries = Object.entries(imported.cells);
  if (existingPopulated + importedEntries.length > SHEET_LIMITS.maxPopulatedCells) {
    throw tooLarge(`${SHEET_LIMITS.maxPopulatedCells} populated cells`);
  }

  ydoc.transact(() => {
    const yRows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
    const yCols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
    const yColMeta = ydoc.getMap(SHEET_YDOC_KEYS.colMeta);
    const yCells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
    const addedCols = nextCols.slice(current.cols.length);
    if (addedCols.length > 0) {
      yCols.push(addedCols);
      for (const cid of addedCols) yColMeta.set(cid, nextColMeta[cid]);
    }
    if (addedRowIds.length > 0) yRows.push(addedRowIds);
    for (const [oldKey, rawVal] of importedEntries) {
      const [oldR, oldC] = oldKey.split(':') as [string, string];
      const newR = rowIdMap.get(oldR);
      const newC = colIdMap.get(oldC);
      if (!newR || !newC) continue;
      let remapped = rawVal;
      if (typeof rawVal === 'string' && rawVal.startsWith('=')) {
        remapped = rawVal.replace(/#\{(!?)([rc][0-9A-Za-z]{1,12}):(!?)([rc][0-9A-Za-z]{1,12})\}/g,
          (_m, absR: string, r: string, absC: string, c: string) =>
            `#{${absR}${rowIdMap.get(r) ?? r}:${absC}${colIdMap.get(c) ?? c}}`);
      }
      yCells.set(cellKey(newR, newC), remapped);
    }
  });

  return { rowCount: current.rows.length + addedRowIds.length, colCount: nextCols.length, populatedCellCount: existingPopulated + importedEntries.length };
}

async function importJob(job: Extract<SheetJob, { kind: 'import' }>, limits: SheetJobLimits, signal?: AbortSignal): Promise<SheetJobResults['import']> {
  const imported = await readFile(job.file, signal);
  const importedJson = JSON.stringify(imported);
  let size: SheetSize | null = null;
  try {
    const change = prepareChange(job.source, limits, (doc) => {
      size = applyImportedSheet(doc, imported, job.mode, job.file.type === 'csv' ? 'CSV' : 'Excel');
    });
    return { change, size, importedJson };
  } catch (error) {
    if (error instanceof SheetUnreadable) return { change: null, size: null, importedJson };
    throw error;
  }
}

/** A new sheet's stored content: the snapshot as the schema reads it, its values, its search text and its size. Throws SheetValidationError or SheetJobRefusal. */
export function newSheetContent(sheet: SheetSnapshotV1, limits: Pick<EvaluateOptions, 'maxSteps' | 'maxDurationMs' | 'timeZone'>) {
  const snapshot = validateSheetSnapshot(sheet);
  const ydoc = sheetToYDoc(snapshot);
  const sizeBytes = encodedStateBytes(ydoc);
  ydoc.destroy();
  if (!withinSizeCap(0, sizeBytes)) throw new SheetJobRefusal(413, 'TOO_LARGE', 'The spreadsheet is too large');
  const populatedCellCount = Object.keys(snapshot.cells).length;
  const computed = populatedCellCount > 0 ? evaluateSheet(snapshot, limits) : createEmptySheetComputed();
  return {
    snapshot, computed, text: projectSheetSearchText(snapshot, computed),
    rowCount: snapshot.rows.length, colCount: snapshot.cols.length, populatedCellCount, sizeBytes,
  };
}

export const EXPORT_INCOMPLETE_MESSAGE = 'Deft could not finish calculating this sheet, so it was not exported. Use fewer formulas or smaller ranges, then try again.';

/** Runs one job. `signal` stops the reading of an Excel file. */
export async function executeSheetJob<K extends SheetJob['kind']>(job: Extract<SheetJob, { kind: K }>, limits: SheetJobLimits, signal?: AbortSignal): Promise<SheetJobResults[K]>;
export async function executeSheetJob(job: SheetJob, jobLimits: SheetJobLimits, signal?: AbortSignal): Promise<SheetJobResults[SheetJob['kind']]> {
  const limits = { ...jobLimits, timeZone: job.timeZone };
  try {
    switch (job.kind) {
      case 'sort': return sortJob(job, limits);
      case 'import': return await importJob(job, limits, signal);
      case 'create': {
        const { snapshot, computed, ...rest } = newSheetContent(await readFile(job.file), limits);
        finished(computed, limits);
        return { ...rest, snapshotJson: JSON.stringify(snapshot), computedJson: JSON.stringify(computed) };
      }
      case 'preview': return await previewXlsx(job.bytes, signal);
      case 'export': {
        const { snapshot, computed } = readSheet(job.source, limits);
        if (computed.incomplete) throw new SheetJobRefusal(400, 'CALCULATION_INCOMPLETE', EXPORT_INCOMPLETE_MESSAGE);
        return { body: job.format === 'CSV'
          ? sheetToCsv(snapshot, computed, { strictNeutralize: job.strictNeutralize === true })
          : sheetToXlsx(job.title, snapshot, computed) };
      }
      case 'values': {
        const { snapshot, computed } = readSheet(job.source, limits);
        return { computed, text: projectSheetSearchText(snapshot, computed) };
      }
    }
  } catch (error) {
    if (error instanceof CsvLimitError) throw new SheetJobRefusal(error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, error.code, error.message);
    if (error instanceof SheetValidationError) throw new SheetJobRefusal(400, 'VALIDATION_ERROR', error.message);
    if (error instanceof XlsxError) throw new SheetJobRefusal(error.status, error.code, error.message);
    throw error;
  }
}
