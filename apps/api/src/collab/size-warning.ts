// The size warning a live document carries, and the origin of the server's own
// changes. No database here: the sheet worker (lib/sheet-worker.ts) uses it too.
import * as Y from 'yjs';
import { COLLAB_LIMITS } from './limits.js';

/**
 * The transaction origin of the server's own changes to a live document (block
 * ids written back, the size warning). Hocuspocus schedules no store for them
 * (`skipStoreHooks`): the store that makes them writes them.
 */
export const SYSTEM_ORIGIN = { source: 'local', skipStoreHooks: true, context: { deft: 'system' } } as const;

const SIZE_WARNING_MAP = 'deft_meta';

/**
 * The most the size warning adds to a document's encoded state: one item with
 * its root type, key and value, and at most one deletion (the value it
 * replaces). Under 100 bytes with the largest client ids and clocks.
 */
export const SIZE_WARNING_BYTES = 128;

/** True when the document already carries the size warning. */
export function hasSizeWarning(doc: Y.Doc): boolean {
  return doc.getMap(SIZE_WARNING_MAP).get('size_warning') === true;
}

/** Turns on `deft_meta.size_warning` in the live document once its state reaches docWarnBytes. Returns true when it set the warning now. */
export function markSizeWarning(doc: Y.Doc, encodedBytes: number): boolean {
  if (encodedBytes < COLLAB_LIMITS.docWarnBytes) return false;
  if (hasSizeWarning(doc)) return false;
  const meta = doc.getMap(SIZE_WARNING_MAP);
  doc.transact(() => meta.set('size_warning', true), SYSTEM_ORIGIN);
  return true;
}

/** Encodes `doc`'s state, setting `deft_meta.size_warning` once its size reaches docWarnBytes. */
export function encodeStateWithSizeWarning(doc: Y.Doc): Uint8Array {
  const state = Y.encodeStateAsUpdate(doc);
  return markSizeWarning(doc, state.byteLength) ? Y.encodeStateAsUpdate(doc) : state;
}
