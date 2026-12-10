// What a permanent sort sends so that the server sorts the sheet this person
// is looking at (POST /api/documents/:id/sheet/sort, `expected_state`).
//
// The stored revision can't say that: a person's own live edits are stored
// only now and then, and the sort stores them first, which moves the revision
// the person just read. Their own Yjs state can: once the live server has
// acknowledged their edits it holds exactly that state, unless someone else's
// edit has landed that this person has not received yet.
import * as Y from 'yjs';

/** The API reads no longer fingerprint (its SHEET_SORT_STATE_MAX_CHARS); a longer one is not sent. */
export const SHEET_SORT_STATE_MAX_CHARS = 1_000_000;

/** How long a sort waits for this person's own edits to be acknowledged. */
export const SORT_ACKNOWLEDGE_WAIT_MS = 5_000;

/**
 * The fingerprint of a sheet's Yjs state: base64 of its Yjs snapshot, which
 * is the state vector plus the deletions (clearing a cell is a deletion, and
 * moves no clock in the state vector).
 */
export function sheetStateFingerprint(ydoc: Y.Doc): string {
  const bytes = Y.encodeSnapshot(Y.snapshot(ydoc));
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/** The part of a Hocuspocus provider this needs: its count of local edits the server has not acknowledged. */
export type EditAcknowledgements = {
  unsyncedChanges: number;
  on(event: 'unsyncedChanges', listener: () => void): unknown;
  off(event: 'unsyncedChanges', listener: () => void): unknown;
};

/**
 * True once the live server has acknowledged every edit made here; false when
 * `timeoutMs` passes first (offline, or an edit the server did not take).
 */
export function whenEditsAcknowledged(provider: EditAcknowledgements, timeoutMs: number = SORT_ACKNOWLEDGE_WAIT_MS): Promise<boolean> {
  if (provider.unsyncedChanges === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (acknowledged: boolean) => {
      clearTimeout(timer);
      provider.off('unsyncedChanges', check);
      resolve(acknowledged);
    };
    const check = () => { if (provider.unsyncedChanges === 0) finish(true); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    provider.on('unsyncedChanges', check);
  });
}
