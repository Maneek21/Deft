import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Y from 'yjs';
import { sheetStateFingerprint, whenEditsAcknowledged, type EditAcknowledgements } from './sheet-sort-fence';

/** A stand-in for the provider's count of unacknowledged edits. */
function fakeProvider(unsynced: number) {
  const listeners = new Set<() => void>();
  const provider: EditAcknowledgements & { acknowledge(): void; listening: () => number } = {
    unsyncedChanges: unsynced,
    on: (_event, listener) => { listeners.add(listener); },
    off: (_event, listener) => { listeners.delete(listener); },
    acknowledge() {
      provider.unsyncedChanges = Math.max(0, provider.unsyncedChanges - 1);
      for (const listener of [...listeners]) listener();
    },
    listening: () => listeners.size,
  };
  return provider;
}

/** Two copies of one sheet, as two people's browsers hold it. */
function twoCopies() {
  const mine = new Y.Doc();
  mine.getMap('sheet_cells').set('r1:c1', 'Venue');
  mine.getMap('sheet_cells').set('r2:c1', 'Catering');
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  return { mine, theirs };
}

const sameState = (doc: Y.Doc, fingerprint: string) =>
  Y.equalSnapshots(Y.snapshot(doc), Y.decodeSnapshot(new Uint8Array(Buffer.from(fingerprint, 'base64'))));

describe('sheet-sort-fence', () => {
  it('two copies holding the same edits have the same fingerprint', () => {
    const { mine, theirs } = twoCopies();
    assert.equal(sheetStateFingerprint(mine), sheetStateFingerprint(theirs));
    assert.ok(sameState(theirs, sheetStateFingerprint(mine)));
  });

  it('an edit one copy has not received changes the fingerprint: a new value, and a cleared cell', () => {
    const { mine, theirs } = twoCopies();
    const before = sheetStateFingerprint(mine);
    theirs.getMap('sheet_cells').set('r3:c1', 'Flowers');
    assert.notEqual(sheetStateFingerprint(theirs), before);
    assert.equal(sameState(theirs, before), false);

    // Clearing a cell deletes it, which moves no clock in the state vector: the deletions are in the fingerprint too.
    const { mine: a, theirs: b } = twoCopies();
    const held = sheetStateFingerprint(a);
    b.getMap('sheet_cells').delete('r2:c1');
    assert.deepEqual(Y.encodeStateVector(a), Y.encodeStateVector(b), 'the state vectors alone are equal');
    assert.equal(sameState(b, held), false);

    // Once the edit arrives, the copies agree again.
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    assert.ok(sameState(b, sheetStateFingerprint(a)));
  });

  it('a large sheet state still encodes (no argument-count limit)', () => {
    const doc = new Y.Doc();
    const cells = doc.getMap('sheet_cells');
    const other = new Y.Doc();
    for (let n = 0; n < 4_000; n += 1) cells.set(`r${n}:c1`, n);
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    // Every other cell cleared on another copy gives thousands of separate deletion ranges.
    for (let n = 0; n < 4_000; n += 2) other.getMap('sheet_cells').delete(`r${n}:c1`);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    const fingerprint = sheetStateFingerprint(doc);
    assert.ok(fingerprint.length > 4_000, `fingerprint of ${fingerprint.length} characters`);
    assert.ok(sameState(other, fingerprint));
  });

  it('with nothing unacknowledged it answers at once', async () => {
    const provider = fakeProvider(0);
    assert.equal(await whenEditsAcknowledged(provider, 50), true);
    assert.equal(provider.listening(), 0);
  });

  it('it waits for every local edit to be acknowledged, then stops listening', async () => {
    const provider = fakeProvider(2);
    let settled: boolean | null = null;
    const waiting = whenEditsAcknowledged(provider, 2_000).then((value) => { settled = value; return value; });
    provider.acknowledge();
    await Promise.resolve();
    assert.equal(settled, null, 'one edit is still unacknowledged');
    provider.acknowledge();
    assert.equal(await waiting, true);
    assert.equal(provider.listening(), 0);
  });

  it('it gives up after the wait when an edit is never acknowledged', async () => {
    const provider = fakeProvider(1);
    assert.equal(await whenEditsAcknowledged(provider, 30), false);
    assert.equal(provider.listening(), 0);
  });
});
