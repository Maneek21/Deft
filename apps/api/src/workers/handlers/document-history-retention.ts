// The daily history retention pass (spec 5.6 "Retention"; plan Task S5),
// over every document's versions, in this order:
// 1. `auto` versions older than 90 days thin to the newest one per UTC
//    calendar day, per document;
// 2. a document whose versions total more than 20 MB (sum of `size_bytes`)
//    drops its oldest `auto` versions until it is under, or until none is
//    left;
// 3. a document whose kept versions alone (named, agent, restore, import and
//    moved) total more than 20 MB (consult change "overflow") thins its
//    `moved` and `import` versions older than 90 days to the newest one per
//    UTC day; its full-access members see "History is over its size limit"
//    (the version list's `history_over_limit`, lib/document-versions.ts).
// `named`, `agent` and `restore` versions are never deleted: every DELETE
// names the kinds it may remove. Deletes are hard (history thinning, which
// the spec sets, not user data) and unaudited; they go in bounded batches,
// each its own statement, so a large workspace never holds locks for long,
// and a run stops after its batch budget (the next day's run continues).
// Times are UTC: `created_at` is stored as UTC wall time.
//
// Each day's run has its own job key, `document-history-retention:<yyyy-mm-dd>`
// (the UTC day it runs on), held as the queue's dedupe key, so a key is never
// reused (consult rule C1) and a day runs once however often the job is
// scheduled. The run schedules the next day's first, so a failing pass never
// ends the chain; the scheduler (lib/job-scheduler.ts) and the worker's
// recurring-job repair (workers/index.ts) schedule it too. This follows M6's
// document-suggestion-expiry.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { HISTORY_FULL_DAYS, HISTORY_MAX_BYTES } from '../../lib/document-versions.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import type { JobData } from '../types.js';

export { HISTORY_FULL_DAYS, HISTORY_MAX_BYTES };

export const DOCUMENT_HISTORY_RETENTION_JOB = 'document-history-retention';
/** The UTC hour the pass runs at, each day (an hour after the suggestion expiry pass). */
const RUN_HOUR_UTC = 4;
/** Versions deleted per statement, and statements per step per run. */
const BATCH_SIZE = 500;
const MAX_BATCHES = 40;

const twoDigits = (n: number) => String(n).padStart(2, '0');

/** The job key of the run on `day`'s UTC date: `document-history-retention:2026-11-27`. */
export function documentHistoryRetentionKey(day: Date): string {
  return `${DOCUMENT_HISTORY_RETENTION_JOB}:${day.getUTCFullYear()}-${twoDigits(day.getUTCMonth() + 1)}-${twoDigits(day.getUTCDate())}`;
}

/** The first run time strictly after `now`: RUN_HOUR_UTC on that day or the next. */
export function nextDocumentHistoryRetentionRun(now: Date): Date {
  const run = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR_UTC));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 1);
  return run;
}

/** Schedules the next day's run once (its day's key). */
export async function ensureDocumentHistoryRetention(now = new Date()): Promise<void> {
  const run = nextDocumentHistoryRetentionRun(now);
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, DOCUMENT_HISTORY_RETENTION_JOB, {}, {
    orgId: null, dedupeKey: documentHistoryRetentionKey(run), delay: run.getTime() - now.getTime(),
  });
}

/** Runs `step` (one bounded DELETE) until a batch comes back short or the budget is spent. Returns how many it deleted. */
async function inBatches(step: () => Promise<number>, batchSize: number, maxBatches: number): Promise<number> {
  let removed = 0;
  for (let n = 0; n < maxBatches; n += 1) {
    const deleted = await step();
    removed += deleted;
    if (deleted < batchSize) break;
  }
  return removed;
}

async function deleted(query: SQL): Promise<number> {
  const result = await db.execute(query);
  return result.rowCount ?? 0;
}

/**
 * The retention pass (the header), as of `now`. `orgId` limits it to one
 * workspace (tests); `batchSize` and `maxBatches` bound each step's deletes.
 * Returns how many versions it deleted.
 */
export async function thinHistory(now: Date, opts: { orgId?: string; batchSize?: number; maxBatches?: number } = {}): Promise<{ removedVersions: number }> {
  const batchSize = Math.max(1, opts.batchSize ?? BATCH_SIZE);
  const maxBatches = Math.max(1, opts.maxBatches ?? MAX_BATCHES);
  // `created_at` is UTC wall time without a zone, so the cutoff goes in as UTC text.
  const cutoff = sql`${new Date(now.getTime() - HISTORY_FULL_DAYS * 24 * 60 * 60 * 1000).toISOString()}::timestamp`;
  const inOrg = (alias: SQL) => (opts.orgId ? sql` AND ${alias}.org_id = ${opts.orgId}` : sql``);
  const keptKinds = sql`('named', 'agent', 'restore', 'import', 'moved')`;

  // 1. Old automatic versions: the newest of each UTC day stays.
  const thinOldAutos = () => deleted(sql`WITH doomed AS (
      SELECT ranked.id FROM (
        SELECT old_auto.id, row_number() OVER (
          PARTITION BY old_auto.document_id, date_trunc('day', old_auto.created_at) ORDER BY old_auto.created_at DESC, old_auto.id DESC) AS day_rank
        FROM document_versions old_auto
        WHERE old_auto.kind = 'auto' AND old_auto.created_at < ${cutoff}${inOrg(sql.raw('old_auto'))}
      ) ranked WHERE ranked.day_rank > 1 LIMIT ${batchSize}
    )
    DELETE FROM document_versions thinned USING doomed WHERE thinned.id = doomed.id AND thinned.kind = 'auto'`);

  // 2. Over the cap: the oldest automatic versions go while the document is still over (each batch measured afresh).
  const dropOldestAutos = () => deleted(sql`WITH heavy AS (
      SELECT heavy_version.document_id, SUM(heavy_version.size_bytes)::bigint - ${HISTORY_MAX_BYTES} AS excess
      FROM document_versions heavy_version WHERE true${inOrg(sql.raw('heavy_version'))}
      GROUP BY heavy_version.document_id HAVING SUM(heavy_version.size_bytes) > ${HISTORY_MAX_BYTES}
    ), ranked AS (
      SELECT capped.id, capped.created_at, heavy.excess,
        COALESCE(SUM(capped.size_bytes) OVER (
          PARTITION BY capped.document_id ORDER BY capped.created_at, capped.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS dropped_before
      FROM document_versions capped JOIN heavy ON heavy.document_id = capped.document_id
      WHERE capped.kind = 'auto'
    ), doomed AS (
      SELECT ranked.id FROM ranked WHERE ranked.dropped_before < ranked.excess ORDER BY ranked.created_at, ranked.id LIMIT ${batchSize}
    )
    DELETE FROM document_versions thinned USING doomed WHERE thinned.id = doomed.id AND thinned.kind = 'auto'`);

  // 3. Kept versions alone over the cap: old moved and import versions thin to the newest of each UTC day.
  const thinOldMoves = () => deleted(sql`WITH heavy AS (
      SELECT kept.document_id FROM document_versions kept
      WHERE kept.kind IN ${keptKinds}${inOrg(sql.raw('kept'))}
      GROUP BY kept.document_id HAVING SUM(kept.size_bytes) > ${HISTORY_MAX_BYTES}
    ), doomed AS (
      SELECT ranked.id FROM (
        SELECT old_move.id, row_number() OVER (
          PARTITION BY old_move.document_id, date_trunc('day', old_move.created_at) ORDER BY old_move.created_at DESC, old_move.id DESC) AS day_rank
        FROM document_versions old_move JOIN heavy ON heavy.document_id = old_move.document_id
        WHERE old_move.kind IN ('moved', 'import') AND old_move.created_at < ${cutoff}
      ) ranked WHERE ranked.day_rank > 1 LIMIT ${batchSize}
    )
    DELETE FROM document_versions thinned USING doomed WHERE thinned.id = doomed.id AND thinned.kind IN ('moved', 'import')`);

  let removedVersions = 0;
  for (const step of [thinOldAutos, dropOldestAutos, thinOldMoves]) removedVersions += await inBatches(step, batchSize, maxBatches);
  return { removedVersions };
}

export async function handleDocumentHistoryRetention(_job: JobData): Promise<void> {
  const now = new Date();
  await ensureDocumentHistoryRetention(now);
  const { removedVersions } = await thinHistory(now);
  if (removedVersions > 0) console.log('[document-history-retention] Thinned <redacted> version(s)');
}
