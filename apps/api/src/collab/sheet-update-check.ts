// Checking a spreadsheet edit without copying the sheet.
//
// Every edit to a live spreadsheet is checked before it is applied or sent on
// (collab/server.ts, checkSize). The full check applies it to a copy of the
// whole document and validates every cell of the result. sheetCellsAfter reads
// only the decoded edit and the parts of the live document it touches, and
// answers one question: is the result certain to pass the full check? It never
// refuses anything. Null means "not certain", and the caller runs the full check.
//
// Why a yes is certain. The live document is known to be valid, holds nothing
// back and has only structs an editor writes (holdsOrdinaryStructs). Yjs
// merges an edit only by adding its structs and marking structs deleted;
// nothing deleted comes back. So it is enough that each struct is harmless on
// its own, whichever of them end up winning over the live ones:
// - a cell, a column's metadata: a valid key and a valid value. The key then
//   holds the old value, the new one or none, and each of those is valid;
// - row and column ids: valid ones, and the arrays stay within the limits even
//   if every id in them counts;
// - a deleted-row or deleted-column mark, where the live document has none for
//   that id: it can only hide cells;
// - deletions of cells, column metadata, rows and columns: they only remove.
// Everything else takes the full check: sheet_meta (its keys must stay
// present), removing a deleted-row or deleted-column mark (its cells show
// again), map entries of several values or with a right neighbour, nested
// types, other root types, structs the document already holds,
// garbage-collected, skipped or missing structs, an update with two sections
// for one client or a section without structs (Y.decodeUpdate and
// Y.applyUpdate read those differently), and anything whose place can't be
// resolved.
//
// The populated-cell cap uses an upper bound: the bound before, plus every
// cell the edit could fill, plus every filled cell an added row or column id
// could show. A result within the cap by that bound, or an edit that can't
// add any cell, passes the cap in the full check too.
import * as Y from 'yjs';
import {
  assertStrictColumnMeta, cellKey, isValidColId, isValidRowId, normalizeCellRawValue, parseCellKey, SHEET_LIMITS, SHEET_YDOC_KEYS,
} from '@deft/sheet-schema';
import type { DecodedUpdate } from './size-account.js';

/** More cell lookups than this for the added rows and columns take the full check. */
const MAX_LOOKUPS = 20_000;

type Root = 'cells' | 'colMeta' | 'rows' | 'cols' | 'deletedRows' | 'deletedCols';
/** Where a struct lives: its root type, and its key when that is a map. */
type Place = { root: Root; key: string | null };
type Placed = { clock: number; end: number; place: Place };

const ROOTS: readonly Root[] = ['cells', 'colMeta', 'rows', 'cols', 'deletedRows', 'deletedCols'];
const ROOT_BY_NAME = new Map<string, Root>(ROOTS.map((root) => [SHEET_YDOC_KEYS[root], root]));

const isPopulated = (value: unknown) => value !== undefined && value !== null && value !== '';

/** The entry of `placed` (ascending, contiguous) that holds `clock`. */
function findPlaced(placed: Placed[] | undefined, clock: number): Placed | null {
  if (!placed) return null;
  let low = 0;
  let high = placed.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const entry = placed[mid]!;
    if (clock < entry.clock) high = mid - 1;
    else if (clock >= entry.end) low = mid + 1;
    else return entry;
  }
  return null;
}

/** How many clients' sections an encoded update says it has: the variable-length number it starts with. */
function sectionCount(update: Uint8Array): number {
  let count = 0;
  let unit = 1;
  for (const byte of update) {
    count += (byte & 127) * unit;
    if (byte < 128) break;
    unit *= 128;
  }
  return count;
}

/**
 * True when `doc` holds only structs an editor writes: none of no length, no
 * live map entry of several values, no map entry that names a right neighbour,
 * and no item that names a neighbour from another place, which a copy would
 * read in that other place. Such a document reads the same as a copy of it,
 * but for the order of rows or columns where an item names its right neighbour
 * at or before its left one; no limit and no validity rule depends on that order.
 * What a later edit does to any other can't be told from the edit alone, so
 * those always take the full check: later edits may be checked alone when this
 * holds for the live document and for its copy with the checked edit applied,
 * so for the live document once it has taken that edit. Walks every struct.
 */
export function holdsOrdinaryStructs(doc: Y.Doc): boolean {
  const { store } = doc;
  if (store.pendingStructs !== null || store.pendingDs !== null) return false;
  // First: Yjs can't look structs up reliably among ones of no length.
  for (const structs of store.clients.values()) if (structs.some((struct) => struct.length === 0)) return false;
  const isBeside = (item: Y.Item, id: Y.ID | null): boolean => {
    if (id === null) return true;
    if (id.clock >= Y.getState(store, id.client)) return false;
    const neighbour = Y.getItem(store, id);
    return neighbour instanceof Y.Item && neighbour.parent === item.parent && neighbour.parentSub === item.parentSub;
  };
  for (const structs of store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item)) continue;
      if (!isBeside(struct, struct.origin) || !isBeside(struct, struct.rightOrigin)) return false;
      if (struct.parentSub !== null && (struct.rightOrigin !== null || (struct.length > 1 && !struct.deleted))) return false;
    }
  }
  return true;
}

/** True when `live` has taken all of `update`: every struct is in it, every deletion is made, and nothing is held back. */
export function hasTaken(live: Y.Doc, update: DecodedUpdate): boolean {
  const { store } = live;
  if (store.pendingStructs !== null || store.pendingDs !== null) return false;
  if (update.structs.some(({ id, length }) => Y.getState(store, id.client) < id.clock + length)) return false;
  for (const [client, ranges] of update.ds.clients) {
    const structs = store.clients.get(client) ?? [];
    for (const { clock, len } of ranges) {
      if (len < 1) continue;
      if (Y.getState(store, client) < clock + len) return false;
      for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i]!.id.clock < clock + len; i += 1) if (!structs[i]!.deleted) return false;
    }
  }
  return true;
}

/**
 * `cells` is an upper bound on the populated cells of `live`, a document that
 * passed the full check and holds only ordinary structs
 * (holdsOrdinaryStructs). Returns that bound for the document with `encoded`
 * applied (`update` is what it decodes to) when the full check is certain to
 * pass on it, else null. The size cap is the caller's. Changes nothing.
 */
export function sheetCellsAfter(live: Y.Doc, encoded: Uint8Array, update: DecodedUpdate, cells: number): number | null {
  const { store } = live;
  if (store.pendingStructs !== null || store.pendingDs !== null) return null;
  const yCells = live.getMap<unknown>(SHEET_YDOC_KEYS.cells);
  const yRows = live.getArray<string>(SHEET_YDOC_KEYS.rows);
  const yCols = live.getArray<string>(SHEET_YDOC_KEYS.cols);
  const marks = {
    deletedRows: live.getMap<unknown>(SHEET_YDOC_KEYS.deletedRows),
    deletedCols: live.getMap<unknown>(SHEET_YDOC_KEYS.deletedCols),
  };
  const rootOf = new Map<unknown, Root>([
    [yCells, 'cells'], [yRows, 'rows'], [yCols, 'cols'], [marks.deletedRows, 'deletedRows'], [marks.deletedCols, 'deletedCols'],
    [live.getMap(SHEET_YDOC_KEYS.colMeta), 'colMeta'],
  ]);

  const placedByClient = new Map<number, Placed[]>();
  const placeAt = (id: Y.ID): Place | null => {
    if (id.clock >= Y.getState(store, id.client)) return findPlaced(placedByClient.get(id.client), id.clock)?.place ?? null;
    const struct = Y.getItem(store, id);
    const root = struct instanceof Y.Item ? rootOf.get(struct.parent) : undefined;
    return root ? { root, key: struct.parentSub } : null;
  };
  /** As Item.getMissing finds the parent: from the neighbours it names, else the root type it names. */
  const placeOf = (item: Y.Item): Place | null => {
    if (!item.origin && !item.rightOrigin) {
      const root = typeof item.parent === 'string' ? ROOT_BY_NAME.get(item.parent) : undefined;
      return root ? { root, key: item.parentSub } : null;
    }
    const left = item.origin ? placeAt(item.origin) : null;
    const right = item.rightOrigin ? placeAt(item.rightOrigin) : null;
    if ((item.origin && !left) || (item.rightOrigin && !right)) return null;
    if (left && right && (left.root !== right.root || left.key !== right.key)) return null;
    return left ?? right;
  };

  /** Cells the change could make count that may not count now. */
  const added = new Set<string>();
  const newRows = new Set<string>();
  const newCols = new Set<string>();
  let rowsLength = yRows.length;
  let colsLength = yCols.length;

  /** True when `item` is harmless at `place`, whether or not it wins there. */
  const isHarmless = (item: Y.Item, { root, key }: Place): boolean => {
    const { content } = item;
    const removed = content instanceof Y.ContentDeleted;
    if (!removed && !(content instanceof Y.ContentAny)) return false;
    if (root === 'rows' || root === 'cols') {
      if (key !== null) return false;
      if (removed) return true;
      const isValid = root === 'rows' ? isValidRowId : isValidColId;
      const ids = root === 'rows' ? newRows : newCols;
      for (const id of (content as Y.ContentAny).arr as unknown[]) {
        if (!isValid(id)) return false;
        ids.add(id);
      }
      if (root === 'rows') rowsLength += item.length;
      else colsLength += item.length;
      return true;
    }
    if (key === null || item.length !== 1 || item.rightOrigin !== null) return false;
    const value: unknown = removed ? undefined : (content as Y.ContentAny).arr[0];
    if (root === 'cells') {
      if (!parseCellKey(key)) return false;
      // Throws for a value the full check refuses.
      if (normalizeCellRawValue(value) !== null && !isPopulated(yCells.get(key))) added.add(key);
      return true;
    }
    if (root === 'colMeta') {
      if (!isValidColId(key)) return false;
      if (!removed) assertStrictColumnMeta(key, value);
      return true;
    }
    // Replacing or removing a mark the live document has could show its cells again.
    if (marks[root].has(key)) return false;
    return (root === 'deletedRows' ? isValidRowId(key) : isValidColId(key)) && (removed || value === true);
  };

  try {
    for (const struct of update.structs) {
      if (!(struct instanceof Y.Item) || struct.length < 1) return null;
      const { client, clock } = struct.id;
      let placed = placedByClient.get(client);
      if (!placed) placedByClient.set(client, placed = []);
      // The next struct the document needs from this client: none missing, none it already holds.
      if (clock !== (placed.at(-1)?.end ?? Y.getState(store, client))) return null;
      const place = placeOf(struct);
      if (!place || !isHarmless(struct, place)) return null;
      placed.push({ clock, end: clock + struct.length, place });
    }
    // One section for each client that has structs, else the update isn't applied as it was decoded.
    if (sectionCount(encoded) !== placedByClient.size) return null;

    // The size charge (size-account.ts) covers what one deletion adds to the
    // encoded state for each struct the edit brings and each live one it
    // deletes, so more deletions among the new structs than that are measured.
    let deletionsOfNew = 0;
    for (const [client, ranges] of update.ds.clients) {
      const held = Y.getState(store, client);
      const end = placedByClient.get(client)?.at(-1)?.end ?? held;
      const structs = store.clients.get(client);
      for (const { clock, len } of ranges) {
        if (len < 1 || clock + len > end) return null;
        if (clock + len > held && (deletionsOfNew += 1) > update.structs.length) return null;
        // Deleting what the edit itself brings leaves less of it, which is as harmless.
        if (!structs || clock >= held) continue;
        for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i]!.id.clock < clock + len; i += 1) {
          const struct = structs[i]!;
          if (!(struct instanceof Y.Item) || struct.deleted) continue;
          const root = rootOf.get(struct.parent);
          if (root !== 'cells' && root !== 'colMeta' && root !== 'rows' && root !== 'cols') return null;
        }
      }
    }
  } catch {
    // A value the full check refuses, or an id that doesn't resolve: the full check decides.
    return null;
  }

  if (newRows.size > 0 && rowsLength > SHEET_LIMITS.maxRows) return null;
  if (newCols.size > 0 && colsLength > SHEET_LIMITS.maxCols) return null;
  if (newRows.size * (yCols.length + newCols.size) + newCols.size * yRows.length > MAX_LOOKUPS) return null;
  const countShown = (rowId: string, colId: string) => {
    const key = cellKey(rowId, colId);
    if (isPopulated(yCells.get(key))) added.add(key);
  };
  if (newRows.size > 0) {
    const cols = [...yCols.toArray(), ...newCols];
    for (const rowId of newRows) for (const colId of cols) countShown(rowId, colId);
  }
  if (newCols.size > 0) {
    const rows = yRows.toArray();
    for (const colId of newCols) for (const rowId of rows) countShown(rowId, colId);
  }

  if (added.size > 0 && cells + added.size > SHEET_LIMITS.maxPopulatedCells) return null;
  return cells + added.size;
}
