import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { cellKey, createEmptySheetComputed, createEmptySheetSnapshot, sheetToSearchText } from '@deft/sheet-schema';
import { COLLAB_LIMITS } from '../src/collab/limits.js';
import { markSizeWarning } from '../src/collab/size-warning.js';
import { db } from '../src/lib/db.js';
import {
  accessLossBarrierCovers,
  applyAccessLossInTx,
  cancelAccessLoss,
  currentAccessGeneration,
  currentOrgAccessGeneration,
  finishAccessLoss,
  onAccessLossInTx,
} from '../src/lib/document-access-change.js';
import { applySheetOpsToSnapshot } from '../src/lib/sheet-edit.js';

test('currentOrgAccessGeneration isolates workspaces while global generation still advances', async () => {
  const orgA = `org-a-${Date.now()}`;
  const orgB = `org-b-${Date.now()}`;
  const docA = `doc-a-${Date.now()}`;
  const docB = `doc-b-${Date.now()}`;

  const globalStart = currentAccessGeneration();
  const orgAStart = currentOrgAccessGeneration(orgA);
  const orgBStart = currentOrgAccessGeneration(orgB);

  const changeB = { orgId: orgB, documentIds: [docB] };
  const resultB = { cancelledActionIds: [] };
  await finishAccessLoss(changeB, resultB);

  assert.equal(currentAccessGeneration(), globalStart + 1);
  assert.equal(currentOrgAccessGeneration(orgA), orgAStart);
  assert.equal(currentOrgAccessGeneration(orgB), orgBStart + 1);

  const changeA = { orgId: orgA, documentIds: [docA] };
  await finishAccessLoss(changeA, { cancelledActionIds: [] });
  assert.equal(currentAccessGeneration(), globalStart + 2);
  assert.equal(currentOrgAccessGeneration(orgA), orgAStart + 1);
  assert.equal(currentOrgAccessGeneration(orgB), orgBStart + 1);
});

test('cancelAccessLoss and failing access-loss hook close barriers immediately', async () => {
  const orgId = `org-barrier-${Date.now()}`;
  const docId = `doc-barrier-${Date.now()}`;
  const userId = `user-barrier-${Date.now()}`;

  const pending = await db.transaction((tx) => applyAccessLossInTx(tx, { orgId, documentIds: [docId], userIds: [userId] }));
  assert.equal(accessLossBarrierCovers(orgId, docId, userId), true);
  cancelAccessLoss(pending);
  assert.equal(accessLossBarrierCovers(orgId, docId, userId), false);

  const boomOrg = `org-boom-${Date.now()}`;
  let shouldThrow = true;
  onAccessLossInTx(async (_tx, change) => {
    if (shouldThrow && change.orgId === boomOrg) throw new Error('hook boom');
    return [];
  });
  await assert.rejects(
    () => db.transaction((tx) => applyAccessLossInTx(tx, { orgId: boomOrg, documentIds: [docId], userIds: [userId] })),
    /hook boom/,
  );
  shouldThrow = false;
  assert.equal(accessLossBarrierCovers(boomOrg, docId, userId), false);
});

test('markSizeWarning returns true only when mutating the document', () => {
  const doc = new Y.Doc();
  try {
    assert.equal(markSizeWarning(doc, COLLAB_LIMITS.docWarnBytes - 1), false);
    assert.equal(markSizeWarning(doc, COLLAB_LIMITS.docWarnBytes), true);
    assert.equal(markSizeWarning(doc, COLLAB_LIMITS.docWarnBytes + 100), false);
  } finally {
    doc.destroy();
  }
});

test('sheetToSearchText sparse path preserves exact row-major order and filters', () => {
  const rows = Array.from({ length: 500 }, (_, i) => `r${i}`);
  const cols = Array.from({ length: 20 }, (_, i) => `c${i}`);
  const colMeta = Object.fromEntries(cols.map((id, i) => [id, {
    name: i < 2 ? `Header${i}` : '',
    type: i === 3 ? ('checkbox' as const) : ('text' as const),
    width: 120,
  }]));
  const snapshot = { ...createEmptySheetSnapshot(1, 1), rows, cols, colMeta, cells: {} };
  const computed = createEmptySheetComputed();
  // Insert out of row-major order.
  computed.values[cellKey('r400', 'c5')] = { t: 'string', v: 'late', d: 'late' };
  computed.values[cellKey('r10', 'c1')] = { t: 'string', v: 'first', d: 'first' };
  computed.values[cellKey('r10', 'c3')] = { t: 'boolean', v: true, d: 'TRUE' };
  computed.values[cellKey('r10', 'c2')] = { t: 'error', v: '#DIV/0!', d: '#DIV/0!' };
  computed.values[cellKey('r10', 'c4')] = { t: 'string', v: 'second', d: 'second' };

  assert.equal(sheetToSearchText(snapshot, computed), 'Header0 Header1 first second late');
  assert.equal(sheetToSearchText(snapshot, computed, 20), 'Header0 Header1 firs');
});

test('applySheetOpsToSnapshot with computeDisplay: false matches mutations without computing display strings', () => {
  const base = createEmptySheetSnapshot(2, 2);
  const ops = [
    { op: 'set_cells' as const, cells: [{ cell: 'A1', raw: 10 }, { cell: 'B1', raw: '=A1*2' }] },
  ];
  const withDisplay = applySheetOpsToSnapshot(base, ops, 'seed-1', 'UTC');
  const withoutDisplay = applySheetOpsToSnapshot(base, ops, 'seed-1', 'UTC', { computeDisplay: false });

  assert.deepEqual(withoutDisplay.proposed, withDisplay.proposed);
  assert.deepEqual(withoutDisplay.changedKeys, withDisplay.changedKeys);
  assert.deepEqual(withoutDisplay.editDetails, withDisplay.editDetails);
  assert.deepEqual(withoutDisplay.cellKeysTouched, withDisplay.cellKeysTouched);

  const b1Key = cellKey(base.rows[0]!, base.cols[1]!);
  assert.equal(withDisplay.suggestionPayload.entries[`cell:${b1Key}`]?.kind, 'cell');
  if (withDisplay.suggestionPayload.entries[`cell:${b1Key}`]?.kind === 'cell') {
    assert.equal(withDisplay.suggestionPayload.entries[`cell:${b1Key}`].afterDisplay, '20');
  }
  if (withoutDisplay.suggestionPayload.entries[`cell:${b1Key}`]?.kind === 'cell') {
    assert.equal(withoutDisplay.suggestionPayload.entries[`cell:${b1Key}`].afterDisplay, '');
  }
});
