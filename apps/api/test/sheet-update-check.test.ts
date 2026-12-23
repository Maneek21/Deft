/**
 * Checking a spreadsheet edit without copying the sheet (src/collab/sheet-update-check.ts).
 * - Two copies of a sheet take the same random edits, one deciding each with
 *   the full check, the other with the partial check and the full one where
 *   that isn't certain: the decision, the reason and the document agree after
 *   every edit. Three people edit at once, with delayed, repeated, reordered,
 *   lost and merged updates, undo, row and column changes, restores, malformed
 *   values, altered bytes and hand-built structs, under low limits so that
 *   every limit is met often.
 * - The cell bound never falls below the real count, nor the size estimate below the real size or the full check's own.
 * - Everyday edits don't need the copy; the ones that must be checked in full are.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/sheet-update-check.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import {
  applySnapshotToYDoc, cellKey, countPopulatedCellsInYDoc, createEmptySnapshot, newColId, newRowId, SHEET_LIMITS, SHEET_YDOC_KEYS as KEYS,
  yDocToSnapshot,
} from '@deft/sheet-schema';
import { encodedStateBytes, setCollabLimitsForTest } from '../src/collab/limits.js';
import { hasTaken, holdsOrdinaryStructs, sheetCellsAfter } from '../src/collab/sheet-update-check.js';
import { chargeFor, SizeAccount, type DecodedUpdate } from '../src/collab/size-account.js';
import { fullSheetCheck, scratchCopy, type FullCheck } from './fixtures/sheet-full-check.js';

/** A small deterministic generator (mulberry32), so a failing run can be replayed by its seed. */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int, pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!, chance: (p: number) => next() < p };
}
type Random = ReturnType<typeof generator>;

/** Row and column ids come from `crypto`: takes them from `r` instead, so a run repeats exactly. Returns the restore. */
function seedIds(r: Random): () => void {
  const original = Object.getOwnPropertyDescriptor(crypto, 'getRandomValues');
  Object.defineProperty(crypto, 'getRandomValues', {
    configurable: true, writable: true, value: (bytes: Uint8Array) => { for (let i = 0; i < bytes.length; i += 1) bytes[i] = r.int(0, 255); return bytes; },
  });
  return () => {
    if (original) Object.defineProperty(crypto, 'getRandomValues', original);
    else Reflect.deleteProperty(crypto, 'getRandomValues');
  };
}

function sheetDoc(rows: number, cols: number, clientID = 5): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  applySnapshotToYDoc(doc, createEmptySnapshot(rows, cols));
  return doc;
}

/** A live sheet as the server holds it: the full check alone, or the partial check first. */
class LiveSheet {
  readonly doc = new Y.Doc();
  account: SizeAccount;
  cells: number | null = null;
  partial = 0;
  full = 0;

  constructor(state: Uint8Array, private readonly mayUsePartial: boolean) {
    this.apply(state);
    this.account = new SizeAccount(encodedStateBytes(this.doc));
  }

  /** Yjs gives a document a new random client id when an update carries structs under its own: both documents keep the same one, so that their sizes compare. */
  private apply(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update);
    this.doc.clientID = 1;
  }

  receive(update: Uint8Array): FullCheck {
    let charge: number;
    let decoded: DecodedUpdate;
    try {
      decoded = Y.decodeUpdate(update);
      charge = chargeFor(update, this.doc, decoded);
    } catch {
      return { accepted: false, reason: 'malformed' };
    }
    if (decoded.structs.some((struct) => struct.length < 1)) return { accepted: false, reason: 'empty struct' };
    let result: FullCheck | null = null;
    if (this.mayUsePartial && this.cells !== null && this.account.fitsFast(charge)) {
      const cells = sheetCellsAfter(this.doc, update, decoded, this.cells);
      if (cells !== null) result = { accepted: true, cells, bound: Infinity };
    }
    const partial = result !== null;
    if (result) this.partial += 1;
    else {
      this.full += 1;
      result = fullSheetCheck(this.doc, update);
    }
    if (!result.accepted) return result;
    const seq = this.account.admit(charge);
    const covered = this.account.covered(seq);
    this.apply(update);
    const taken = hasTaken(this.doc, decoded);
    assert.ok(taken || !partial, 'an edit accepted without a copy is applied whole');
    this.account.settle(seq);
    this.account.rebase(result.bound, covered);
    this.cells = taken ? result.cells : null;
    return result;
  }

  /** A change made by the server itself (a restore, a sort): it was checked elsewhere. */
  write(delta: Uint8Array): void {
    this.apply(delta);
    this.account = new SizeAccount(encodedStateBytes(this.doc));
    this.cells = null;
  }
}

// ---------------------------------------------------------------------------
// Hand-built updates

type Id = { client: number; clock: number };
type Struct = {
  kind: 'any' | 'deleted' | 'gc' | 'skip' | 'binary' | 'type' | 'string';
  values?: unknown[]; len?: number; origin?: Id | null; right?: Id | null; parent?: string | Id; key?: string | null;
};

class Bytes {
  readonly out: number[] = [];
  uint(n: number): this {
    let rest = n;
    while (rest > 127) { this.out.push(128 | (rest % 128)); rest = Math.floor(rest / 128); }
    this.out.push(rest);
    return this;
  }
  text(value: string): this {
    const encoded = new TextEncoder().encode(value);
    this.uint(encoded.length);
    this.out.push(...encoded);
    return this;
  }
  id({ client, clock }: Id): this { return this.uint(client).uint(clock); }
  any(value: unknown): this {
    if (typeof value === 'string') { this.out.push(119); return this.text(value); }
    if (value === null) { this.out.push(126); return this; }
    if (value === undefined) { this.out.push(127); return this; }
    if (typeof value === 'boolean') { this.out.push(value ? 120 : 121); return this; }
    if (typeof value === 'number') {
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value);
      this.out.push(123);
      for (let i = 0; i < 8; i += 1) this.out.push(view.getUint8(i));
      return this;
    }
    if (Array.isArray(value)) {
      this.out.push(117);
      this.uint(value.length);
      for (const item of value) this.any(item);
      return this;
    }
    const entries = Object.entries(value as object);
    this.out.push(118);
    this.uint(entries.length);
    for (const [key, item] of entries) this.text(key).any(item);
    return this;
  }
}

function buildUpdate(sections: Array<{ client: number; clock: number; structs: Struct[] }>, deletions: Array<Id & { len: number }>): Uint8Array {
  const b = new Bytes();
  b.uint(sections.length);
  for (const { client, clock, structs } of sections) {
    b.uint(structs.length).uint(client).uint(clock);
    for (const s of structs) {
      if (s.kind === 'gc' || s.kind === 'skip') { b.uint(s.kind === 'gc' ? 0 : 10).uint(s.len ?? 1); continue; }
      const ref = { deleted: 1, binary: 3, string: 4, type: 7, any: 8 }[s.kind];
      const bare = !s.origin && !s.right;
      b.out.push(ref | (s.origin ? 128 : 0) | (s.right ? 64 : 0) | (typeof s.key === 'string' ? 32 : 0));
      if (s.origin) b.id(s.origin);
      if (s.right) b.id(s.right);
      if (bare) {
        if (typeof s.parent === 'string') b.uint(1).text(s.parent);
        else b.uint(0).id(s.parent ?? { client: 1, clock: 0 });
        if (typeof s.key === 'string') b.text(s.key);
      }
      if (s.kind === 'deleted') b.uint(s.len ?? 1);
      else if (s.kind === 'binary') b.uint(2).uint(1).uint(2);
      else if (s.kind === 'string') b.text('text');
      else if (s.kind === 'type') b.uint(1); // a Y.Map
      else {
        b.uint(s.values?.length ?? 0);
        for (const value of s.values ?? []) b.any(value);
      }
    }
  }
  const byClient = new Map<number, Array<Id & { len: number }>>();
  for (const d of deletions) byClient.set(d.client, [...(byClient.get(d.client) ?? []), d]);
  b.uint(byClient.size);
  for (const [client, ranges] of byClient) {
    b.uint(client).uint(ranges.length);
    for (const { clock, len } of ranges) b.uint(clock).uint(len);
  }
  return Uint8Array.from(b.out);
}

// ---------------------------------------------------------------------------
// Random edits

const deep = (levels: number): unknown => (levels === 0 ? 1 : { a: [deep(levels - 1)] });
const cellValue = (r: Random): unknown => r.pick<unknown>(['', 'x', 'text', 12, -0.5, true, false, null, '=A1+B2', `v${r.int(0, 99)}`]);
const badValue = (r: Random): unknown => r.pick<unknown>([
  NaN, Infinity, { a: 1 }, [1, 2], deep(40), 'x'.repeat(SHEET_LIMITS.maxCellChars + 1), `=${'1'.repeat(SHEET_LIMITS.maxFormulaChars)}`, 10n,
  Uint8Array.of(1, 2), () => new Y.Map(), () => new Y.Array(), () => new Y.Text('t'), () => new Y.XmlElement('p'), () => new Y.Doc(),
]);
const real = (value: unknown): unknown => (typeof value === 'function' ? (value as () => unknown)() : value);
const colMetaValue = (r: Random, bad: boolean): unknown => {
  const good = { name: `Col ${r.int(0, 9)}`, type: r.pick(['auto', 'text', 'number']), width: r.int(SHEET_LIMITS.minColWidth, SHEET_LIMITS.maxColWidth) };
  if (!bad) return r.chance(0.3) ? { ...good, type: 'select', options: [{ id: 'a', label: 'A' }] } : good;
  return r.pick<unknown>([{ ...good, width: 1.5 }, { ...good, extra: 1 }, { ...good, name: '' }, { ...good, options: [] }, 'x', null, deep(20), () => new Y.Map(),
    withPrototypeKey(good), withPrototypeKey({ name: good.name, type: good.type }), { ...good, format: withPrototypeKey({ decimals: 1 }) },
    { ...good, type: 'select', options: [withPrototypeKey({ id: 'a', label: 'A' })] },
    { ...good, format: { decimals: 99 } }, { ...good, type: 'select', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }]);
};
/** `value` with an own key `__proto__`, which reading an encoded value turns into its prototype. */
const withPrototypeKey = (value: object): unknown => JSON.parse(`{"__proto__":{"width":120},${JSON.stringify(value).slice(1)}`);
const BAD_KEYS = ['', 'x', 'r1', 'c1', 'r1:c1:c2', '__proto__', 'constructor', 'r:c', 'r1:r2'];
const ROOT_NAMES = [...Object.values(KEYS), 'deft_meta', 'document', 'other'];

class Person {
  doc!: Y.Doc;
  undo!: Y.UndoManager;
  private made: Uint8Array[] = [];

  constructor(state: Uint8Array, readonly r: Random) { this.join(state); }

  join(state: Uint8Array): void {
    this.doc?.destroy();
    this.doc = new Y.Doc();
    this.doc.clientID = this.r.int(2, 2 ** 31);
    Y.applyUpdate(this.doc, state);
    const { doc } = this;
    this.undo = new Y.UndoManager([doc.getMap(KEYS.cells), doc.getArray(KEYS.rows), doc.getArray(KEYS.cols), doc.getMap(KEYS.colMeta), doc.getMap(KEYS.deletedRows),
      doc.getMap(KEYS.deletedCols)] as unknown as ConstructorParameters<typeof Y.UndoManager>[0], { trackedOrigins: new Set(['me']), captureTimeout: 0 });
    doc.on('update', (update: Uint8Array, origin: unknown) => { if (origin === 'me' || origin === this.undo) this.made.push(update); });
  }

  /** Receives a change. A person who missed earlier ones may not be able to take it, and starts again from the live state. */
  take(update: Uint8Array, live: Y.Doc): void {
    try {
      Y.applyUpdate(this.doc, update);
    } catch {
      this.join(Y.encodeStateAsUpdate(live));
    }
  }

  /** Makes one change and returns the updates it sent. */
  edit(): Uint8Array[] {
    this.made = [];
    const { doc, r } = this;
    const rows = doc.getArray<string>(KEYS.rows);
    const cols = doc.getArray<string>(KEYS.cols);
    const cells = doc.getMap<unknown>(KEYS.cells);
    const deletedRows = doc.getMap<unknown>(KEYS.deletedRows);
    const deletedCols = doc.getMap<unknown>(KEYS.deletedCols);
    const colMeta = doc.getMap<unknown>(KEYS.colMeta);
    const rowIds = rows.toArray().filter((id) => typeof id === 'string');
    const colIds = cols.toArray().filter((id) => typeof id === 'string');
    const aRow = () => (rowIds.length > 0 && !r.chance(0.05) ? r.pick(rowIds) : r.pick(['rGone', 'rOther', newRowId()]));
    const aCol = () => (colIds.length > 0 && !r.chance(0.05) ? r.pick(colIds) : r.pick(['cGone', newColId()]));
    const kind = r.int(0, 99);
    try {
      if (kind < 4) this.undo.undo();
      else if (kind < 7) this.undo.redo();
      else doc.transact(() => {
        if (kind < 30) cells.set(cellKey(aRow(), aCol()), cellValue(r));
        else if (kind < 36) cells.delete(cellKey(aRow(), aCol()));
        else if (kind < 42) for (let i = r.int(2, 25); i > 0; i -= 1) cells.set(cellKey(aRow(), aCol()), cellValue(r));
        else if (kind < 50) rows.insert(r.int(0, rows.length), Array.from({ length: r.int(1, 3) }, () => (r.chance(0.2) ? aRow() : newRowId())));
        else if (kind < 56 && rows.length > 0) {
          const at = r.int(0, rows.length - 1);
          const id = rows.get(at);
          if (r.chance(0.7)) for (const key of [...cells.keys()]) if (key.startsWith(`${id}:`)) cells.delete(key);
          if (r.chance(0.85)) deletedRows.set(id, true);
          if (r.chance(0.9)) rows.delete(at, 1);
        } else if (kind < 60 && rows.length > 1) {
          const id = rows.get(r.int(0, rows.length - 1));
          rows.delete(rows.toArray().indexOf(id), 1);
          rows.insert(r.int(0, rows.length), [id]);
        } else if (kind < 65) {
          const id = r.chance(0.2) ? aCol() : newColId();
          cols.insert(r.int(0, cols.length), [id]);
          colMeta.set(id, colMetaValue(r, false));
        } else if (kind < 69 && cols.length > 0) {
          const at = r.int(0, cols.length - 1);
          const id = cols.get(at);
          if (r.chance(0.7)) for (const key of [...cells.keys()]) if (key.endsWith(`:${id}`)) cells.delete(key);
          colMeta.delete(id);
          deletedCols.set(id, true);
          if (r.chance(0.9)) cols.delete(at, 1);
        } else if (kind < 73) colMeta.set(aCol(), colMetaValue(r, false));
        else if (kind < 76) doc.getMap(KEYS.meta).set(r.pick(['frozenRows', 'frozenCols']), r.int(0, 10));
        else if (kind < 78 && deletedRows.size > 0) deletedRows.delete(r.pick([...deletedRows.keys()]));
        else if (kind < 80) rows.delete(0, r.int(0, rows.length));
        // From here on, changes no editor makes.
        else if (kind < 85) cells.set(cellKey(aRow(), aCol()), real(badValue(r)));
        else if (kind < 87) cells.set(r.pick(BAD_KEYS), r.pick<unknown>([1, null, '']));
        else if (kind < 89) colMeta.set(r.chance(0.8) ? aCol() : r.pick(BAD_KEYS), real(colMetaValue(r, true)));
        else if (kind < 91) (r.chance(0.5) ? rows : cols).insert(0, [real(r.pick<unknown>(['bad id', 1, null, {}, () => new Y.Map(), 'r1', 'c1'])) as string]);
        else if (kind < 93) r.pick([deletedRows, deletedCols]).set(r.pick([...BAD_KEYS, 'rGone', 'cGone', aRow()]), r.pick<unknown>([true, false, 1]));
        else if (kind < 95) doc.getMap(KEYS.meta).set(r.pick(['frozenRows', 'formatVersion', 'other']), r.pick<unknown>([1, -1, 99, 1.5, 'x', null]));
        else if (kind < 96) doc.getMap(KEYS.meta).delete(r.pick(['frozenRows', 'formatVersion']));
        else if (kind < 97) doc.getMap('deft_meta').set('note', real(r.pick<unknown>([deep(30), 'x', () => new Y.Map()])));
        else if (kind < 98) doc.getMap('other').set('a', 1);
        else if (kind < 99) doc.getXmlFragment('document').insert(0, [new Y.XmlElement('p')]);
        else {
          // A key added and removed at once leaves only a deleted struct.
          const key = r.pick([...BAD_KEYS, cellKey(aRow(), aCol())]);
          cells.set(key, 1);
          cells.delete(key);
        }
      }, 'me');
    } catch {
      // A value Yjs itself won't take: what was made before it is still sent.
    }
    return this.made;
  }
}

const structLength = ({ kind, values, len }: Struct): number =>
  (kind === 'any' ? values?.length ?? 0 : kind === 'string' ? 4 : kind === 'deleted' || kind === 'gc' || kind === 'skip' ? len ?? 1 : 1);

/** Structs an editor never writes: random neighbours, parents, keys and contents, mostly from known pieces. */
function handBuilt(r: Random, live: Y.Doc): Uint8Array {
  const clients = [...live.store.clients.keys()];
  const heldId = (): Id => {
    const client = r.pick(clients);
    return { client, clock: r.int(0, Y.getState(live.store, client) - 1) };
  };
  const currentIds: Id[] = [];
  for (const root of [KEYS.cells, KEYS.deletedRows, KEYS.colMeta]) for (const item of live.getMap(root)._map.values()) currentIds.push(item.id);
  const rows = live.getArray<string>(KEYS.rows).toArray();
  const cols = live.getArray<string>(KEYS.cols).toArray();
  const rowId = () => (rows.length > 0 ? r.pick(rows) : 'r1');
  const colId = () => (cols.length > 0 ? r.pick(cols) : 'c1');
  const keyFor = (root: string): string | null => {
    if (r.chance(0.08)) return r.pick([null, ...BAD_KEYS]);
    if (root === KEYS.rows || root === KEYS.cols) return null;
    if (root === KEYS.deletedRows) return rowId();
    if (root === KEYS.deletedCols || root === KEYS.colMeta) return colId();
    if (root === KEYS.meta) return r.pick(['frozenRows', 'frozenCols', 'formatVersion']);
    return cellKey(rowId(), colId());
  };
  const valueFor = (root: string): unknown => {
    if (r.chance(0.08)) return r.pick<unknown>([1, null, undefined, 'x', deep(5), NaN, true]);
    if (root === KEYS.rows) return r.chance(0.5) ? rowId() : newRowId();
    if (root === KEYS.cols) return r.chance(0.5) ? colId() : newColId();
    if (root === KEYS.deletedRows || root === KEYS.deletedCols) return true;
    if (root === KEYS.colMeta) return real(colMetaValue(r, r.chance(0.15)));
    if (root === KEYS.meta) return 1;
    return r.pick<unknown>(['', 'x', 5, false, null]);
  };
  const made: Id[] = [];
  const anId = (): Id => (made.length > 0 && r.chance(0.35) ? r.pick(made) : currentIds.length > 0 && r.chance(0.7) ? r.pick(currentIds) : heldId());
  const sections = Array.from({ length: r.pick([1, 1, 1, 2]) }, () => {
    const client = r.chance(0.1) ? live.clientID : r.chance(0.8) ? r.int(2, 2 ** 40) : r.pick(clients);
    const start = Y.getState(live.store, client) + (r.chance(0.05) ? r.pick([-1, 1, 5]) : 0);
    let clock = Math.max(0, start);
    const first = clock;
    const structs = Array.from({ length: r.int(1, 4) }, (): Struct => {
      const root = r.chance(0.93) ? r.pick(Object.values(KEYS)) : r.pick(ROOT_NAMES);
      const s: Struct = { kind: r.chance(0.75) ? 'any' : r.pick(['deleted', 'deleted', 'gc', 'skip', 'binary', 'type', 'string'] as const) };
      const where = r.int(0, 9);
      if (where < 3) s.origin = anId();
      else if (where < 4) s.right = anId();
      else if (where < 5) { s.origin = anId(); s.right = anId(); }
      else { s.parent = r.chance(0.95) ? root : anId(); s.key = keyFor(root); }
      // A key next to a neighbour says nothing: the neighbour's counts.
      if (where < 5 && r.chance(0.2)) s.key = keyFor(root);
      s.values = Array.from({ length: r.chance(0.8) ? 1 : r.int(0, 3) }, () => valueFor(root));
      s.len = r.chance(0.9) ? 1 : r.int(0, 3);
      made.push({ client, clock });
      clock += structLength(s);
      return s;
    });
    return { client, clock: first, structs };
  });
  const deletions = Array.from({ length: r.pick([0, 0, 1, 2]) }, () => ({ ...anId(), len: r.chance(0.9) ? 1 : r.int(0, 4) }));
  if (r.chance(0.08)) {
    // One client's structs in two sections.
    const at = r.int(0, sections.length - 1);
    const { client, clock, structs } = sections[at]!;
    const cut = r.int(0, structs.length);
    const second = { client, clock: clock + structs.slice(0, cut).reduce((sum, s) => sum + structLength(s), 0), structs: structs.slice(cut) };
    sections.splice(at, 1, { client, clock, structs: structs.slice(0, cut) });
    sections.splice(r.int(at + 1, sections.length), 0, second);
  }
  if (r.chance(0.05)) sections.splice(r.int(0, sections.length), 0, { client: r.chance(0.5) ? sections[0]!.client : r.int(2, 2 ** 31), clock: r.int(0, 3), structs: [] });
  return buildUpdate(sections, deletions);
}

function alterBytes(r: Random, update: Uint8Array): Uint8Array {
  const kind = r.int(0, 3);
  if (kind === 0) return update.slice(0, r.int(0, update.length));
  const out = Uint8Array.from(update);
  if (kind === 1) for (let i = r.int(1, 3); i > 0; i -= 1) out[r.int(0, out.length - 1)] = r.int(0, 255);
  else if (kind === 2) out[r.int(0, out.length - 1)]! ^= 1 << r.int(0, 7);
  else return Uint8Array.from([...out.slice(0, r.int(0, out.length)), r.int(0, 255), ...out.slice(r.int(0, out.length))]);
  return out;
}

function lowerSheetLimits(limits: Partial<Record<'maxRows' | 'maxCols' | 'maxPopulatedCells', number>>): () => void {
  const previous = { maxRows: SHEET_LIMITS.maxRows, maxCols: SHEET_LIMITS.maxCols, maxPopulatedCells: SHEET_LIMITS.maxPopulatedCells };
  Object.assign(SHEET_LIMITS, limits);
  return () => { Object.assign(SHEET_LIMITS, previous); };
}

/** The document waits for a missing update, or holds a struct no editor writes. */
const isStuck = (doc: Y.Doc) => !holdsOrdinaryStructs(doc);

/** True when a row or column item names its right neighbour at or before its left one: Yjs then places it by what arrived first. */
const namesNeighboursCrossed = (doc: Y.Doc): boolean => [KEYS.rows, KEYS.cols].some((root) => {
  const places = new Map<unknown, number>();
  for (let item = doc.getArray(root)._start; item; item = item.right) places.set(item, places.size);
  const placeOf = (id: Y.ID) => places.get(Y.getItem(doc.store, id))! + id.clock / 2 ** 53;
  return [...places.keys()].some((item) => item instanceof Y.Item && item.origin && item.rightOrigin && placeOf(item.rightOrigin) <= placeOf(item.origin));
});
/** A sheet as it reads, whatever the order of its rows and columns. */
const unordered = (read: unknown): unknown => {
  if (typeof read === 'string') return read;
  const sheet = read as ReturnType<typeof yDocToSnapshot>;
  return { ...sheet, rows: [...sheet.rows].sort(), cols: [...sheet.cols].sort() };
};

const visible = (doc: Y.Doc): unknown => {
  try {
    return yDocToSnapshot(doc, { allowOverCellCap: true });
  } catch (error) {
    return String(error);
  }
};

// ---------------------------------------------------------------------------

const STEPS = Number(process.env.SHEET_CHECK_STEPS ?? 600);
const FIRST_SEED = Number(process.env.SHEET_CHECK_SEED ?? 1_000);
const SEEDS = Array.from({ length: 20 }, (_, i) => FIRST_SEED + i * 7919);

test('the partial check decides every random edit as the full check does', async (t) => {
  // Yjs reports every held-back or odd update, and every client id it changes.
  const { log, warn } = console;
  Object.assign(console, { log: () => undefined, warn: () => undefined });
  t.after(() => { Object.assign(console, { log, warn }); });
  const totals = { edits: 0, accepted: 0, refused: 0, partial: 0, full: 0 };
  const reasons = new Map<string, number>();

  for (const [n, seed] of SEEDS.entries()) {
    await t.test(`seed ${seed}`, () => {
      const r = generator(seed);
      const restoreIds = seedIds(r);
      const restoreSheet = lowerSheetLimits({ maxRows: 24, maxCols: 9, maxPopulatedCells: 30 });
      // Every fourth run keeps the document near its size cap.
      const restoreCollab = setCollabLimitsForTest(n % 4 === 3 ? { docWarnBytes: 2_500, docMaxBytes: 3_500 } : { docWarnBytes: 60_000, docMaxBytes: 400_000 });
      try {
        /** A new sheet, from half empty to well over the cell limit. */
        const newSheet = (): Uint8Array => {
          const doc = sheetDoc(12, 6);
          const filled = r.pick([0.15, 0.35, 0.4, 0.8]);
          for (const row of doc.getArray<string>(KEYS.rows).toArray()) {
            for (const col of doc.getArray<string>(KEYS.cols).toArray()) if (r.chance(filled)) doc.getMap(KEYS.cells).set(cellKey(row, col), 'kept');
          }
          return Y.encodeStateAsUpdate(doc);
        };
        let state = newSheet();
        let reference = new LiveSheet(state, false);
        let sheet = new LiveSheet(state, true);
        const people = [0, 1, 2].map(() => new Person(state, r));
        /** Sent, not yet delivered. */
        const inFlight: Array<{ from: Person; update: Uint8Array }> = [];
        const sent: Uint8Array[] = [];
        const versionDoc = sheetDoc(20, 8);
        versionDoc.getMap(KEYS.cells).set(cellKey(versionDoc.getArray<string>(KEYS.rows).get(0), versionDoc.getArray<string>(KEYS.cols).get(0)), 'kept');

        const deliver = (update: Uint8Array, from: Person | null) => {
          const expected = reference.receive(update);
          const got = sheet.receive(update);
          const context = `seed ${seed}, edit ${totals.edits}`;
          totals.edits += 1;
          assert.equal(got.accepted, expected.accepted, `${context}: ${JSON.stringify(expected)}`);
          if (!expected.accepted) {
            assert.equal(!got.accepted && got.reason, expected.reason, context);
            totals.refused += 1;
            const reason = expected.reason.replace(/ for .*| key: .*/s, '');
            reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
            // A refused frame closes the connection; the person comes back with a fresh copy.
            from?.join(Y.encodeStateAsUpdate(sheet.doc));
          } else {
            totals.accepted += 1;
            assert.ok(sheet.cells === null || sheet.cells >= countPopulatedCellsInYDoc(sheet.doc), `${context}: the cell bound is too low`);
            for (const person of people) if (person !== from && !r.chance(0.15)) person.take(update, sheet.doc);
          }
          assert.deepEqual(Buffer.from(Y.encodeStateAsUpdate(sheet.doc)), Buffer.from(Y.encodeStateAsUpdate(reference.doc)), `${context}: the documents differ`);
          const read = visible(sheet.doc);
          assert.deepEqual(read, visible(reference.doc), context);
          if (sheet.cells !== null && totals.edits % 4 === 0) {
            const copy = visible(scratchCopy(sheet.doc));
            const compared = namesNeighboursCrossed(sheet.doc) ? [unordered(copy), unordered(read)] : [copy, read];
            assert.deepEqual(compared[0], compared[1], `${context}: a copy reads differently, so the partial check must not run`);
          }
          // Measured on a copy, a size can be a few bytes under the live document's: Yjs merges structs differently in the two.
          assert.ok(sheet.account.estimate >= Math.min(encodedStateBytes(sheet.doc), reference.account.estimate), `${context}: the size estimate is too low`);
        };

        /** The latest state that holds only ordinary structs and nothing back. */
        let sound = state;
        /** Unloaded and loaded again, as it was or as it last was sound. */
        const reload = (keep: boolean) => {
          state = keep ? Y.encodeStateAsUpdate(sheet.doc) : sound;
          totals.partial += sheet.partial;
          totals.full += sheet.full;
          reference = new LiveSheet(state, false);
          sheet = new LiveSheet(state, true);
          inFlight.length = 0;
          sent.length = 0;
          for (const other of people) other.join(state);
        };

        for (let step = 0; step < STEPS; step += 1) {
          // A document gathers history, so it is replaced now and then.
          if (step % 100 === 99) {
            sound = newSheet();
            reload(false);
          }
          // A document that waits for good is left after a few edits.
          if (!isStuck(sheet.doc)) sound = Y.encodeStateAsUpdate(sheet.doc);
          else if (r.chance(0.2)) reload(false);
          const roll = r.int(0, 99);
          // Every second run is mostly hand-built structs.
          const kind = n % 2 === 1 && roll >= 25 && roll < 62 ? 80 : roll;
          const person = r.pick(people);
          if (kind < 62) {
            for (const update of person.edit()) {
              sent.push(update);
              if (r.chance(0.12)) inFlight.push({ from: person, update });
              else deliver(update, person);
            }
          } else if (kind < 68 && inFlight.length > 0) {
            const [late] = inFlight.splice(r.int(0, inFlight.length - 1), 1);
            if (!r.chance(0.1)) deliver(late!.update, late!.from);
          } else if (kind < 72) {
            // What a provider sends when it connects.
            deliver(Y.encodeStateAsUpdate(person.doc, Y.encodeStateVector(sheet.doc)), person);
            person.take(Y.encodeStateAsUpdate(sheet.doc), sheet.doc);
          } else if (kind < 74 && sent.length > 1) {
            deliver(Y.mergeUpdates([r.pick(sent.slice(-10)), r.pick(sent.slice(-10))]), null);
          } else if (kind < 76 && sent.length > 0) deliver(r.pick(sent.slice(-20)), null);
          else if (kind < 93) deliver(handBuilt(r, sheet.doc), null);
          else if (kind < 98 && sent.length > 0) deliver(alterBytes(r, r.pick(sent.slice(-20))), null);
          else if (kind === 98) {
            // A restore, or an agent's edit: it doesn't come from a socket.
            const version = yDocToSnapshot(versionDoc);
            let copy: Y.Doc;
            let vector: Uint8Array;
            try {
              copy = scratchCopy(sheet.doc);
              copy.clientID = r.int(2, 2 ** 31);
              vector = Y.encodeStateVector(copy);
              applySnapshotToYDoc(copy, r.chance(0.3) ? createEmptySnapshot(r.int(1, 20), r.int(1, 8)) : version);
            } catch {
              // A version over the limits, say.
              continue;
            }
            const delta = Y.encodeStateAsUpdate(copy, vector);
            const failures = [reference, sheet].map((live) => {
              try {
                live.write(delta);
                return null;
              } catch (error) {
                return String(error);
              }
            });
            assert.equal(failures[0], failures[1], `seed ${seed}: only one document could take a restore`);
            if (failures[0]) {
              reload(false);
              continue;
            }
            for (const other of people) other.take(delta, sheet.doc);
          } else if (step % 7 === 0) reload(!isStuck(sheet.doc));
        }
        totals.partial += sheet.partial;
        totals.full += sheet.full;
      } finally {
        restoreCollab();
        restoreSheet();
        restoreIds();
      }
    });
  }
  t.diagnostic(`${totals.edits} edits compared: ${totals.accepted} accepted (${totals.partial} without a copy), ${totals.refused} refused, ${totals.full} checked in full`);
  t.diagnostic(`reasons: ${JSON.stringify(Object.fromEntries([...reasons].sort((a, b) => b[1] - a[1])))}`);
  // The run means something only if it exercises both ways of deciding, and refusals for every kind of limit.
  assert.ok(totals.edits > STEPS * 10);
  assert.ok(totals.partial > totals.edits / 10);
  for (const reason of ['cell cap', 'size cap', 'malformed', 'empty struct']) assert.ok((reasons.get(reason) ?? 0) > 0, reason);
  for (const code of ['ROW_LIMIT_EXCEEDED', 'COL_LIMIT_EXCEEDED', 'INVALID_SHEET']) assert.ok([...reasons.keys()].some((key) => key.startsWith(code)), code);
});

const partialCheck = (live: Y.Doc, update: Uint8Array, cells: number) => sheetCellsAfter(live, update, Y.decodeUpdate(update), cells);

/** The bound after `change`, made by an editor on a copy of `live`; null when it needs the full check. */
function boundAfter(live: Y.Doc, cells: number, change: (doc: Y.Doc) => void): number | null {
  const editor = scratchCopy(live);
  editor.clientID = 77;
  const updates: Uint8Array[] = [];
  editor.on('update', (update: Uint8Array) => updates.push(update));
  editor.transact(() => change(editor));
  assert.equal(updates.length, 1);
  assert.equal(fullSheetCheck(live, updates[0]!).accepted, true);
  return partialCheck(live, updates[0]!, cells);
}

function sheetWith(cells: number) {
  const doc = sheetDoc(20, 6);
  const rows = doc.getArray<string>(KEYS.rows).toArray();
  const cols = doc.getArray<string>(KEYS.cols).toArray();
  doc.transact(() => { for (let i = 0; i < cells; i += 1) doc.getMap(KEYS.cells).set(cellKey(rows[Math.floor(i / 6)]!, cols[i % 6]!), i); });
  return { doc, rows, cols };
}

test('everyday edits are decided without a copy, and count what they add', () => {
  const { doc, rows, cols } = sheetWith(30);
  const first = cellKey(rows[0]!, cols[0]!);
  const empty = cellKey(rows[19]!, cols[0]!);
  assert.equal(boundAfter(doc, 30, (d) => d.getMap(KEYS.cells).set(first, 'new')), 30);
  assert.equal(boundAfter(doc, 30, (d) => d.getMap(KEYS.cells).set(empty, 'new')), 31);
  assert.equal(boundAfter(doc, 30, (d) => d.getMap(KEYS.cells).delete(first)), 30);
  assert.equal(boundAfter(doc, 30, (d) => { for (const row of rows) d.getMap(KEYS.cells).set(cellKey(row, cols[1]!), 1); }), 45);
  assert.equal(boundAfter(doc, 30, (d) => d.getArray(KEYS.rows).insert(5, [newRowId()])), 30);
  assert.equal(boundAfter(doc, 30, (d) => {
    const id = newColId();
    d.getArray(KEYS.cols).insert(2, [id]);
    d.getMap(KEYS.colMeta).set(id, { name: 'New', type: 'auto', width: 120 });
  }), 30);
  assert.equal(boundAfter(doc, 30, (d) => {
    d.getMap(KEYS.deletedRows).set(rows[2]!, true);
    for (const col of cols) d.getMap(KEYS.cells).delete(cellKey(rows[2]!, col));
    d.getArray(KEYS.rows).delete(2, 1);
  }), 30);
  assert.equal(boundAfter(doc, 30, (d) => {
    d.getArray(KEYS.rows).delete(2, 1);
    d.getArray(KEYS.rows).insert(8, [rows[2]!]);
  }), 36, 'a moved row counts its cells once more');
});

test('at the cell limit an edit that adds no cell needs no copy, and one that adds a cell does', () => {
  const restore = lowerSheetLimits({ maxPopulatedCells: 30 });
  try {
    const { doc, rows, cols } = sheetWith(30);
    assert.equal(boundAfter(doc, 30, (d) => d.getMap(KEYS.cells).set(cellKey(rows[0]!, cols[0]!), 'new')), 30);
    const editor = scratchCopy(doc);
    editor.clientID = 78;
    const vector = Y.encodeStateVector(editor);
    editor.getMap(KEYS.cells).set(cellKey(rows[19]!, cols[0]!), 1);
    const update = Y.encodeStateAsUpdate(editor, vector);
    assert.equal(partialCheck(doc, update, 30), null);
    assert.deepEqual(fullSheetCheck(doc, update), { accepted: false, reason: 'cell cap' });
  } finally {
    restore();
  }
});

test('changes that can show cells again, change the sheet settings or wait for a missing update are checked in full', () => {
  const { doc, rows } = sheetWith(12);
  doc.getMap(KEYS.deletedRows).set(rows[0]!, true);
  assert.equal(boundAfter(doc, 12, (d) => d.getMap(KEYS.deletedRows).delete(rows[0]!)), null);
  assert.equal(boundAfter(doc, 12, (d) => d.getMap(KEYS.deletedRows).set(rows[0]!, true)), null);
  assert.equal(boundAfter(doc, 12, (d) => d.getMap(KEYS.meta).set('frozenRows', 2)), null);
  assert.equal(boundAfter(doc, 12, (d) => d.getMap('deft_meta').set('note', 1)), null);

  const editor = scratchCopy(doc);
  editor.clientID = 79;
  const updates: Uint8Array[] = [];
  editor.on('update', (update: Uint8Array) => updates.push(update));
  editor.getArray<string>(KEYS.rows).insert(0, [newRowId()]);
  editor.getArray<string>(KEYS.rows).insert(1, [newRowId()]);
  assert.equal(partialCheck(doc, updates[1]!, 12), null, 'its predecessor is missing');
  Y.applyUpdate(doc, updates[1]!);
  assert.equal(partialCheck(doc, updates[0]!, 12), null, 'the document holds an update back');
});

test('structs no editor writes are checked in full, and keep the document on the full check', () => {
  const { doc, rows, cols } = sheetWith(12);
  doc.getMap(KEYS.deletedRows).set(rows[0]!, true);
  const key = cellKey(rows[1]!, cols[0]!);
  const cell = doc.getMap(KEYS.cells)._map.get(key)!.id;
  const mark = doc.getMap(KEYS.deletedRows)._map.get(rows[0]!)!.id;
  const row = doc.getArray(KEYS.rows)._start!.id;
  const alone = (struct: Struct) => buildUpdate([{ client: 90, clock: 0, structs: [struct] }], []);
  const bound = (struct: Struct) => partialCheck(doc, alone(struct), 12);

  assert.equal(bound({ kind: 'any', values: ['x'], origin: cell }), 12, 'an ordinary overwrite');
  assert.equal(bound({ kind: 'any', values: ['x'], origin: cell, key: 'no cell key' }), 12, 'a key next to a neighbour is not read');
  assert.equal(bound({ kind: 'any', values: ['x'], right: cell, key }), null);
  assert.equal(bound({ kind: 'any', values: ['r1'], origin: row, key }), 12, 'and the item is a row id like its neighbour');
  // Lands after the mark and takes its place, without a deletion in the update.
  assert.equal(bound({ kind: 'deleted', origin: mark }), null);
  assert.equal(bound({ kind: 'any', values: ['x'], right: cell }), null);
  assert.equal(bound({ kind: 'any', values: ['x', 'y'], origin: cell }), null);
  assert.equal(bound({ kind: 'any', values: [], parent: KEYS.cells, key }), null);
  assert.equal(bound({ kind: 'any', values: ['x'], origin: cell, right: row }), null);
  assert.equal(bound({ kind: 'any', values: ['x'], origin: { client: 90, clock: 0 } }), null);
  assert.equal(bound({ kind: 'any', values: ['x'], parent: KEYS.cells, key: null }), null);
  assert.equal(bound({ kind: 'any', values: ['r1'], parent: KEYS.rows, key: 'x' }), null);
  assert.equal(bound({ kind: 'gc', len: 1 }), null);
  assert.equal(bound({ kind: 'type', parent: KEYS.cells, key }), null);

  assert.equal(holdsOrdinaryStructs(doc), true);
  for (const struct of [
    { kind: 'any', values: ['x'], right: cell },
    { kind: 'any', values: ['x', 'y'], origin: cell },
    { kind: 'any', values: [], parent: KEYS.cells, key: cellKey(rows[19]!, cols[0]!) },
  ] satisfies Struct[]) {
    const copy = scratchCopy(doc);
    Y.applyUpdate(copy, alone(struct));
    assert.equal(holdsOrdinaryStructs(copy), false);
  }
});

test('after a full check, rows put in the middle or several at once leave the next edits to the partial check', () => {
  const { doc } = sheetWith(12);
  const after = (change: (rows: Y.Array<string>) => void) => {
    const copy = scratchCopy(doc);
    copy.clientID = 80;
    change(copy.getArray<string>(KEYS.rows));
    const full = fullSheetCheck(doc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)));
    return full.accepted ? full.cells : 'refused';
  };
  assert.equal(after((rows) => rows.insert(5, [newRowId()])), 12);
  assert.equal(after((rows) => rows.insert(5, [newRowId(), newRowId(), newRowId()])), 12);
  assert.equal(after((rows) => rows.push([newRowId(), newRowId()])), 12);
  assert.equal(after((rows) => { rows.insert(3, [newRowId()]); rows.insert(3, [newRowId(), newRowId()]); rows.delete(4, 1); }), 12);
});

test('a struct of no length in a stored sheet keeps it on the full check, also where a copy leaves it out', () => {
  const doc = new Y.Doc();
  // The first struct of its client: an encoded state starts after it.
  Y.applyUpdate(doc, buildUpdate([{ client: 90, clock: 0, structs: [
    { kind: 'any', values: [], parent: KEYS.rows }, { kind: 'any', values: ['r1'], parent: KEYS.rows },
  ] }], []));
  const copy = scratchCopy(doc);
  assert.equal(copy.store.clients.get(90)!.length, 1);
  assert.equal(holdsOrdinaryStructs(copy), true);
  assert.equal(holdsOrdinaryStructs(doc), false);

  // The last one of its client, after an item whose neighbour has to be looked up.
  const last = sheetWith(12).doc;
  last.getArray(KEYS.rows).insert(1, ['rNext']);
  const [structs] = last.store.clients.values();
  const { id } = structs!.at(-1)!;
  structs!.push(new Y.GC(Y.createID(id.client, id.clock + 1), 0));
  assert.equal(holdsOrdinaryStructs(last), false);
});

test('an item beside one from another place keeps the document on the full check', () => {
  const { doc, rows, cols } = sheetWith(12);
  const key = cellKey(rows[10]!, cols[0]!);
  const first: Struct = { kind: 'any', values: ['a'], parent: KEYS.cells, key };
  const clear = { client: 90, clock: 0, len: 1 };
  Y.applyUpdate(doc, buildUpdate([{ client: 90, clock: 0, structs: [first] }], [clear]));
  assert.equal(holdsOrdinaryStructs(doc), true);
  // Only its second value is new, and Yjs puts that next to the first item.
  const update = buildUpdate([{ client: 90, clock: 0, structs: [{ kind: 'any', values: ['rSecond0', 'rSecond1'], parent: KEYS.rows }] }], []);
  assert.equal(partialCheck(doc, update, 12), null);
  const full = fullSheetCheck(doc, update);
  assert.equal(full.accepted && full.cells, null);
  Y.applyUpdate(doc, update);
  assert.equal(holdsOrdinaryStructs(doc), false);
});

test('an update with two sections for one client, or a section without structs, is checked in full', () => {
  const { doc, rows, cols } = sheetWith(12);
  const cell = (row: number, value: string): Struct => ({ kind: 'any', values: [value], parent: KEYS.cells, key: cellKey(rows[row]!, cols[0]!) });
  const one = { client: 90, clock: 0, structs: [cell(10, 'a')] };
  const next = { client: 90, clock: 1, structs: [cell(11, 'b')] };
  const other = { client: 91, clock: 0, structs: [cell(12, 'c')] };
  const bound = (...sections: Parameters<typeof buildUpdate>[0]) => partialCheck(doc, buildUpdate(sections, []), 12);
  assert.equal(bound({ ...one, structs: [...one.structs, ...next.structs] }), 14);
  assert.equal(bound(one, other), 14);
  assert.equal(bound(one, next), null);
  assert.equal(bound(one, other, next), null);
  assert.equal(bound(one, { client: 91, clock: 0, structs: [] }), null);
  assert.equal(bound(one, { client: 90, clock: 1, structs: [] }), null);

  const update = buildUpdate([one, next], []);
  Y.applyUpdate(doc, update);
  assert.equal(hasTaken(doc, Y.decodeUpdate(update)), false, 'only the second section is read, and it waits for the first');
});

test('an edit under the client id of the server document is decided like any other', () => {
  const { doc, rows, cols } = sheetWith(12);
  doc.clientID = 90;
  const key = cellKey(rows[10]!, cols[0]!);
  const update = buildUpdate([{ client: 90, clock: 0, structs: [{ kind: 'any', values: ['x'], parent: KEYS.cells, key }] }], []);
  assert.equal(partialCheck(doc, update, 12), 13);
  const full = fullSheetCheck(doc, update);
  assert.equal(full.accepted && full.cells, 13);
  Y.applyUpdate(doc, update);
  assert.equal(hasTaken(doc, Y.decodeUpdate(update)), true);
  assert.equal(doc.getMap(KEYS.cells).get(key), 'x');
  // The next one, whichever id the document took meanwhile.
  assert.equal(boundAfter(doc, 13, (d) => d.getMap(KEYS.cells).set(key, 'y')), 13);
});

test('a document has taken an update once every struct is in it and every deletion is made', () => {
  const { doc, rows, cols } = sheetWith(12);
  const editor = scratchCopy(doc);
  editor.clientID = 81;
  editor.getMap(KEYS.cells).delete(cellKey(rows[0]!, cols[0]!));
  editor.getMap(KEYS.cells).set(cellKey(rows[1]!, cols[0]!), 'new');
  const update = Y.decodeUpdate(Y.encodeStateAsUpdate(editor, Y.encodeStateVector(doc)));
  assert.equal(hasTaken(doc, update), false);
  assert.equal(hasTaken(doc, { structs: [], ds: update.ds }), false, 'a deletion is missing');
  assert.equal(hasTaken(doc, { structs: update.structs, ds: { clients: new Map() } as typeof update.ds }), false, 'a struct is missing');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(editor));
  assert.equal(hasTaken(doc, update), true);
  Y.applyUpdate(doc, buildUpdate([{ client: 92, clock: 4, structs: [{ kind: 'any', values: ['r1'], parent: KEYS.rows }] }], []));
  assert.equal(hasTaken(doc, update), false, 'something is held back');
});
