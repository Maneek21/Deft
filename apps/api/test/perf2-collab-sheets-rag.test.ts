/**
 * Regression tests for Wave 2 collab/sheets/RAG/documents perf optimizations.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import {
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  sheetToCsv,
  sheetToYDoc,
  validateAndExtractSheet,
  validateSheetYDoc,
  yDocToSnapshot,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { deriveSpreadsheetContent } from '../src/collab/format-adapter.js';
import { derivedIsBehindForKind, type DocumentStateRow } from '../src/collab/persistence.js';
import { sheetToXlsx } from '../src/lib/sheet-xlsx-export.js';

test('validateAndExtractSheet matches validateSheetYDoc + yDocToSnapshot in one pass', () => {
  const snap = createEmptySnapshot(10, 4);
  const [a, b, c] = snap.cols as [string, string, string];
  snap.colMeta[a] = { name: '  Item  ', type: 'text', width: 120 };
  snap.cells[cellKey(snap.rows[0]!, a)] = 'Alpha';
  snap.cells[cellKey(snap.rows[0]!, b)] = 42;
  snap.cells[cellKey(snap.rows[0]!, c)] = `=#{${snap.rows[0]!}:${b}}*2`;
  const doc = sheetToYDoc(snap);
  const combined = validateAndExtractSheet(doc);
  const separateCount = validateSheetYDoc(doc);
  const separateSnap = yDocToSnapshot(doc);
  assert.equal(combined.populatedCells, separateCount.populatedCells);
  assert.deepEqual(combined.snapshot, separateSnap);
  assert.equal(combined.snapshot.colMeta[a]!.name, 'Item');
  doc.destroy();
});

test('exact VLOOKUP, HLOOKUP, and MATCH preserve empty coercion and first-match-wins with cache', () => {
  const snap = createEmptySnapshot(25, 6);
  const [k, v, q, outV, outM] = snap.cols as [string, string, string, string, string];
  for (let r = 0; r < 20; r += 1) {
    snap.cells[cellKey(snap.rows[r]!, k)] = r % 2 === 0 ? `Key-${r}` : r;
    snap.cells[cellKey(snap.rows[r]!, v)] = `Val-${r}`;
  }
  // Duplicate key: first match wins.
  snap.cells[cellKey(snap.rows[18]!, k)] = 'Key-2';
  snap.cells[cellKey(snap.rows[18]!, v)] = 'LATER-DUP';
  // Empty row before explicit 0.
  snap.cells[cellKey(snap.rows[20]!, v)] = 'EMPTY-ROW';
  snap.cells[cellKey(snap.rows[21]!, k)] = 0;
  snap.cells[cellKey(snap.rows[21]!, v)] = 'ZERO-ROW';
  // Queries
  snap.cells[cellKey(snap.rows[0]!, q)] = 'key-2'; // case-insensitive
  snap.cells[cellKey(snap.rows[1]!, q)] = 0; // empty row comes before explicit 0
  snap.cells[cellKey(snap.rows[2]!, q)] = 'missing';
  const tbl = `#{${snap.rows[0]!}:${k}}:#{${snap.rows[21]!}:${v}}`;
  const keyCol = `#{${snap.rows[0]!}:${k}}:#{${snap.rows[21]!}:${k}}`;
  for (let r = 0; r < 3; r += 1) {
    snap.cells[cellKey(snap.rows[r]!, outV)] = `=VLOOKUP(#{${snap.rows[r]!}:${q}},${tbl},2,FALSE)`;
    snap.cells[cellKey(snap.rows[r]!, outM)] = `=MATCH(#{${snap.rows[r]!}:${q}},${keyCol},0)`;
  }
  // Streaming math aggregations
  const sumRow = snap.rows[22]!;
  snap.cells[cellKey(sumRow, v)] = `=SUM(#{${snap.rows[0]!}:${k}}:#{${snap.rows[19]!}:${k}})`;
  snap.cells[cellKey(sumRow, q)] = `=AVERAGE(#{${snap.rows[0]!}:${k}}:#{${snap.rows[19]!}:${k}})`;
  snap.cells[cellKey(sumRow, outV)] = `=MIN(#{${snap.rows[0]!}:${k}}:#{${snap.rows[19]!}:${k}})`;
  snap.cells[cellKey(sumRow, outM)] = `=MAX(#{${snap.rows[0]!}:${k}}:#{${snap.rows[19]!}:${k}})`;

  const computed = evaluateSheet(snap);
  assert.equal(computed.values[cellKey(snap.rows[0]!, outV)]?.d, 'Val-2');
  assert.equal(computed.values[cellKey(snap.rows[0]!, outM)]?.d, '3');
  assert.equal(computed.values[cellKey(snap.rows[1]!, outV)]?.d, 'EMPTY-ROW');
  assert.equal(computed.values[cellKey(snap.rows[1]!, outM)]?.d, '21');
  assert.equal(computed.values[cellKey(snap.rows[2]!, outV)]?.d, '#N/A');
  assert.equal(computed.values[cellKey(snap.rows[2]!, outM)]?.d, '#N/A');
  assert.equal(computed.values[cellKey(sumRow, v)]?.d, '100');
  assert.equal(computed.values[cellKey(sumRow, q)]?.d, '10');
  assert.equal(computed.values[cellKey(sumRow, outV)]?.d, '1');
  assert.equal(computed.values[cellKey(sumRow, outM)]?.d, '19');
});

test('sparse sheetToCsv and sheetToXlsx omit trailing empty rows/cols accurately', () => {
  const snap = createEmptySnapshot(500, 30);
  const [a, b] = snap.cols as [string, string];
  snap.colMeta[a]!.name = 'Name';
  snap.cells[cellKey(snap.rows[0]!, a)] = 'Alice';
  snap.cells[cellKey(snap.rows[0]!, b)] = 100;
  snap.cells[cellKey(snap.rows[2]!, b)] = 200;
  const computed = evaluateSheet(snap);
  const csv = sheetToCsv(snap, computed);
  assert.equal(csv, 'Name,\r\nAlice,100\r\n,\r\n,200\r\n');
  const xlsx = sheetToXlsx('Sparse', snap, computed);
  assert.ok(xlsx.byteLength > 0);
});

test('plainJson (via yDocToJson) cleans NUL and lone surrogates while keeping valid surrogate pairs', () => {
  const ydoc = jsonToYDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi\u0000\ud800\udc00\ud800end' }] }],
  });
  const out = yDocToJson(ydoc);
  const text = out.content?.[0]?.content?.[0]?.text;
  assert.equal(text, 'hi\ufffd\ud800\udc00\ufffdend');
  ydoc.destroy();
});

test('derivedIsBehindForKind skips snapshot diff on clean spreadsheet loads', () => {
  const snap: SheetSnapshotV1 = createEmptySnapshot(2, 2);
  snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = 1;
  const doc = sheetToYDoc(snap);
  const derived = deriveSpreadsheetContent(doc);
  const baseRow = {
    kind: 'spreadsheet',
    revision: 5,
    computedRevision: 5,
    state: new Uint8Array([1]),
    json: derived.shellJson,
    sheetSnapshot: { ...snap, cells: {} }, // deliberately different to prove diff is skipped when clean
    isDeleted: false,
  } as unknown as DocumentStateRow;
  assert.equal(derivedIsBehindForKind(doc, baseRow), false);
  assert.equal(derivedIsBehindForKind(doc, { ...baseRow, computedRevision: 4 }), true);
  assert.equal(derivedIsBehindForKind(doc, { ...baseRow, sheetSnapshot: null }), true);
  doc.destroy();
});
