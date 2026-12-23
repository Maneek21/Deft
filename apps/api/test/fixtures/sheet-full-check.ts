/**
 * The full check of a spreadsheet edit: the edit applied to a copy of the
 * whole document, and every cell of the result validated and counted. The
 * reference the partial check (src/collab/sheet-update-check.ts) is compared with.
 */
import * as Y from 'yjs';
import { countPopulatedCellsInYDoc, SheetValidationError, validateSheetYDoc } from '@deft/sheet-schema';
import { withinSheetCellCap } from '../../src/collab/format-adapter.js';
import { encodedStateBytes, withinSizeCap } from '../../src/collab/limits.js';
import { markSizeWarning } from '../../src/collab/persistence.js';
import { holdsOrdinaryStructs } from '../../src/collab/sheet-update-check.js';
import { boundFor } from '../../src/collab/size-account.js';

export type FullCheck =
  | { accepted: true; cells: number | null; bound: number }
  | { accepted: false; reason: string };

export function scratchCopy(document: Y.Doc): Y.Doc {
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(document));
  scratch.clientID = document.clientID;
  return scratch;
}

function normalizedBytes(scratch: Y.Doc): number {
  try {
    validateSheetYDoc(scratch, { allowOverCellCap: true });
  } catch {
    // Measured all the same.
  }
  markSizeWarning(scratch, encodedStateBytes(scratch));
  return encodedStateBytes(scratch);
}

export function fullSheetCheck(document: Y.Doc, update: Uint8Array): FullCheck {
  let after: Y.Doc | null = null;
  try {
    after = scratchCopy(document);
    Y.applyUpdate(after, update);
    const beforeCells = countPopulatedCellsInYDoc(document);
    const { populatedCells } = validateSheetYDoc(after, { allowOverCellCap: true });
    if (!withinSheetCellCap(beforeCells, populatedCells)) return { accepted: false, reason: 'cell cap' };
    const cells = holdsOrdinaryStructs(document) && holdsOrdinaryStructs(after) ? populatedCells : null;
    markSizeWarning(after, encodedStateBytes(after));
    const bytes = encodedStateBytes(after);
    if (!withinSizeCap(0, bytes) && !withinSizeCap(normalizedBytes(scratchCopy(document)), bytes)) return { accepted: false, reason: 'size cap' };
    const exact = after.store.pendingStructs === null && after.store.pendingDs === null;
    return { accepted: true, cells, bound: exact ? bytes : boundFor(after, bytes) };
  } catch (error) {
    return { accepted: false, reason: error instanceof SheetValidationError ? `${error.code}: ${error.message}` : 'malformed' };
  } finally {
    after?.destroy();
  }
}
