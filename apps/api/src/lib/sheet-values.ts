// Finishes a sheet calculation that stopped at the time limit of the server's
// own thread: in a worker (sheet-worker-runner.ts), which has much more time.
import { and, eq, sql } from 'drizzle-orm';
import { documents, documentSpreadsheets } from '@deft/db/documents';
import type { SheetComputedV1, SheetSnapshotV1 } from '@deft/sheet-schema';
import { db } from './db.js';
import { runSheetJob } from './sheet-worker-runner.js';
import { getOrgTimezone } from './task-dates.js';

/**
 * `computed`, or when it was cut off by the clock, the finished values of
 * `snapshot`. Values that stopped at the limit of steps stay as they are: that
 * limit gives the same everywhere. Throws when no worker is free or it fails.
 */
export async function finishedValues(snapshot: SheetSnapshotV1, computed: SheetComputedV1, timeZone: string, signal?: AbortSignal): Promise<SheetComputedV1> {
  if (computed.incomplete !== 'time') return computed;
  const { result } = await runSheetJob<'values'>(Infinity, () => ({ kind: 'values', timeZone, source: { snapshotJson: JSON.stringify(snapshot) } }), { signal });
  return result.computed;
}

/** Late enough for the store that asked to be committed. */
const FINISH_AFTER_MS = 1_000;
const waiting = new Set<string>();

/**
 * Soon after a store whose values were cut off by the clock: works them out and
 * puts them, and the search text made from them, in place of the stored ones,
 * unless a newer store has replaced those. The content and its revision stay
 * as they are. When it can't, the values keep their mark, and whoever reads
 * them next calculates again.
 */
export function finishStoredValuesSoon(orgId: string, documentId: string): void {
  const key = `${orgId}:${documentId}`;
  if (waiting.has(key)) return;
  waiting.add(key);
  setTimeout(() => {
    waiting.delete(key);
    finishStoredValues(orgId, documentId).catch(() => console.error('[sheets] the values of a stored sheet could not be finished; the next reader calculates them'));
  }, FINISH_AFTER_MS).unref();
}

export async function finishStoredValues(orgId: string, documentId: string): Promise<void> {
  const here = and(eq(documentSpreadsheets.document_id, documentId), eq(documentSpreadsheets.org_id, orgId));
  const unfinished = and(here, sql`${documentSpreadsheets.computed_json}->>'incomplete' = 'time'`);
  const [row] = await db.select({ snapshotJson: sql<string>`${documentSpreadsheets.snapshot_json}::text`, valuesOf: documentSpreadsheets.computed_revision })
    .from(documentSpreadsheets).where(unfinished).limit(1);
  if (!row) return;
  const timeZone = await getOrgTimezone(orgId);
  const { result } = await runSheetJob<'values'>(Infinity, () => ({ kind: 'values', timeZone, source: { snapshotJson: row.snapshotJson } }));
  if (result.computed.incomplete === 'time') return;
  await db.transaction(async (tx) => {
    // The one lock order (collab/persistence.ts): the document, then its sheet.
    const document = and(eq(documents.id, documentId), eq(documents.org_id, orgId));
    await tx.select({ id: documents.id }).from(documents).where(document).for('update');
    const updated = await tx.update(documentSpreadsheets).set({ computed_json: result.computed })
      .where(and(unfinished, eq(documentSpreadsheets.computed_revision, row.valuesOf)))
      .returning({ id: documentSpreadsheets.document_id });
    if (updated.length > 0) await tx.update(documents).set({ content_text: result.text }).where(document);
  });
}
