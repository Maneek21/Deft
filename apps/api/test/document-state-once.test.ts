/**
 * Encoding a live document's state once while applying the size warning
 * (src/collab/size-warning.ts, src/lib/sheet-jobs.ts).
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import type * as YType from 'yjs';

const actualY = await import('yjs');
let fullStateEncodes = 0;
mock.module('yjs', {
  namedExports: {
    ...actualY,
    encodeStateAsUpdate(doc: YType.Doc, encodedTargetStateVector?: Uint8Array) {
      if (encodedTargetStateVector === undefined) fullStateEncodes += 1;
      return actualY.encodeStateAsUpdate(doc, encodedTargetStateVector);
    },
  },
});

const { cellKey, createEmptySnapshot, sheetToYDoc } = await import('@deft/sheet-schema');
const { setCollabLimitsForTest } = await import('../src/collab/limits.js');
const { encodeStateWithSizeWarning, hasSizeWarning, markSizeWarning, SYSTEM_ORIGIN } = await import('../src/collab/size-warning.js');
const { executeSheetJob, WORKER_LIMITS } = await import('../src/lib/sheet-jobs.js');

function cloneWithSameClientId(doc: YType.Doc): YType.Doc {
  const copy = new actualY.Doc();
  actualY.applyUpdate(copy, actualY.encodeStateAsUpdate(doc));
  copy.clientID = doc.clientID;
  return copy;
}

function markThenEncode(doc: YType.Doc): Uint8Array {
  markSizeWarning(doc, actualY.encodeStateAsUpdate(doc).byteLength);
  return actualY.encodeStateAsUpdate(doc);
}

test('markSizeWarning returns false under the limit, true when crossing it, and false once marked', (t) => {
  t.after(setCollabLimitsForTest({ docWarnBytes: 200 }));
  const doc = new actualY.Doc();
  const origins: unknown[] = [];
  doc.on('afterTransaction', (tr) => {
    if (tr.origin === SYSTEM_ORIGIN) origins.push(tr.origin);
  });
  try {
    doc.getText('body').insert(0, 'short');
    assert.equal(markSizeWarning(doc, actualY.encodeStateAsUpdate(doc).byteLength), false);
    assert.equal(hasSizeWarning(doc), false);
    assert.equal(origins.length, 0);

    doc.getText('body').insert(5, 'x'.repeat(250));
    assert.equal(markSizeWarning(doc, actualY.encodeStateAsUpdate(doc).byteLength), true);
    assert.equal(hasSizeWarning(doc), true);
    assert.equal(origins.length, 1);

    assert.equal(markSizeWarning(doc, actualY.encodeStateAsUpdate(doc).byteLength), false);
    assert.equal(hasSizeWarning(doc), true);
    assert.equal(origins.length, 1);
  } finally {
    doc.destroy();
  }
});

test('encodeStateWithSizeWarning matches mark + encode byte for byte and encodes once when the warning does not change', (t) => {
  t.after(setCollabLimitsForTest({ docWarnBytes: 200 }));
  const doc = new actualY.Doc();
  doc.clientID = 42;
  try {
    // Under the warning limit: one encoding, no warning written.
    doc.getText('body').insert(0, 'small');
    const underCopy = cloneWithSameClientId(doc);
    try {
      const expected = markThenEncode(underCopy);
      fullStateEncodes = 0;
      const actual = encodeStateWithSizeWarning(doc);
      assert.equal(fullStateEncodes, 1);
      assert.deepEqual(actual, expected);
      assert.equal(hasSizeWarning(doc), false);
    } finally {
      underCopy.destroy();
    }

    // Crossing the warning limit now: sets the warning and encodes twice.
    doc.getText('body').insert(5, 'a'.repeat(250));
    const crossCopy = cloneWithSameClientId(doc);
    try {
      const expected = markThenEncode(crossCopy);
      fullStateEncodes = 0;
      const actual = encodeStateWithSizeWarning(doc);
      assert.equal(fullStateEncodes, 2);
      assert.deepEqual(actual, expected);
      assert.equal(hasSizeWarning(doc), true);
    } finally {
      crossCopy.destroy();
    }

    // Already carrying the warning: one encoding, unchanged bytes.
    doc.getText('body').insert(doc.getText('body').length, 'more');
    const markedCopy = cloneWithSameClientId(doc);
    try {
      const expected = markThenEncode(markedCopy);
      fullStateEncodes = 0;
      const actual = encodeStateWithSizeWarning(doc);
      assert.equal(fullStateEncodes, 1);
      assert.deepEqual(actual, expected);
      assert.equal(hasSizeWarning(doc), true);
    } finally {
      markedCopy.destroy();
    }
  } finally {
    doc.destroy();
  }
});

test('a sheet job encodes full state once before and once after the edit when the warning does not change', async (t) => {
  const s = createEmptySnapshot(4, 2);
  const col = s.cols[0]!;
  s.cells[cellKey(s.rows[0]!, col)] = 'Value';
  s.cells[cellKey(s.rows[1]!, col)] = 1;
  s.cells[cellKey(s.rows[2]!, col)] = 3;
  s.cells[cellKey(s.rows[3]!, col)] = 2;

  const doc = sheetToYDoc(s);
  try {
    const unmarkedState = actualY.encodeStateAsUpdate(doc);
    const restoreHigh = setCollabLimitsForTest({ docWarnBytes: 1_000_000 });
    t.after(restoreHigh);
    fullStateEncodes = 0;
    await executeSheetJob({ kind: 'sort', source: { state: unmarkedState }, colId: col, direction: 'desc', preserveHeaderRow: true }, WORKER_LIMITS);
    assert.equal(fullStateEncodes, 2);
    restoreHigh();

    const restoreLow = setCollabLimitsForTest({ docWarnBytes: 1 });
    t.after(restoreLow);
    markSizeWarning(doc, unmarkedState.byteLength);
    const markedState = actualY.encodeStateAsUpdate(doc);
    fullStateEncodes = 0;
    await executeSheetJob({ kind: 'sort', source: { state: markedState }, colId: col, direction: 'desc', preserveHeaderRow: true }, WORKER_LIMITS);
    assert.equal(fullStateEncodes, 2);
  } finally {
    doc.destroy();
  }
});
