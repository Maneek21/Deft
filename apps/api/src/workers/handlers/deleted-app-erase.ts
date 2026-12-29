// The daily clean-up of deleted apps: an app deleted 30 days ago is erased
// with its records (lib/deleted-app-erase.ts), each in its own transaction, and
// then the emptied sets of links that erased apps left, in small parts. It keeps its
// days as old-records-retention.ts does: a job key for each UTC day, the next
// day scheduled first.
//
// Nothing is erased in the first hour after the server started. A restored
// backup holds the job of its day, and the queue starts an overdue job at
// once: whoever restored it to get an app back has that hour to do so.
import { dueDeletedApps, eraseDeletedApp, eraseLeftOverSets } from '../../lib/deleted-app-erase.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import type { JobData } from '../types.js';

export const DELETED_APP_ERASE_JOB = 'deleted-app-erase';
/** The UTC hour the pass runs at, each day (an hour after the pass over old records). */
const RUN_HOUR_UTC = 6;
const HOUR_MS = 3_600_000;
/** No further app or part of the sets is begun after this long: a job may take 120 s in all (workers/index.ts). */
const BEGIN_WITHIN_MS = 60_000;
const NEXT_PART_MS = 10 * 60_000;

/** The job key of the run on `day`'s UTC date: `deleted-app-erase:2026-12-29`. */
export const deletedAppEraseKey = (day: Date): string => `${DELETED_APP_ERASE_JOB}:${day.toISOString().slice(0, 10)}`;

/** The first run time strictly after `now`: RUN_HOUR_UTC on that day or the next. */
export function nextDeletedAppEraseRun(now: Date): Date {
  const run = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR_UTC));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 1);
  return run;
}

/** Schedules the next day's run once (its day's key). */
export async function ensureDeletedAppErase(now = new Date()): Promise<void> {
  const run = nextDeletedAppEraseRun(now);
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, DELETED_APP_ERASE_JOB, {}, {
    orgId: null, dedupeKey: deletedAppEraseKey(run), delay: run.getTime() - now.getTime(),
  });
}

/** One more run `delay` from now. `key` names it, so that two runs at once queue it once. */
const runAgain = (key: string, delay: number, data: Record<string, unknown>) =>
  enqueue(QUEUE_NAMES.SCHEDULED_JOBS, DELETED_APP_ERASE_JOB, data, { orgId: null, dedupeKey: `${DELETED_APP_ERASE_JOB}:${key}`, delay });

/** The clocks are for tests: `uptimeMs` since the server started, `beganMs` since this pass began. */
type Clocks = { now?: Date; uptimeMs?: number; beganMs?: () => number };

export async function handleDeletedAppErase(job: Pick<JobData, 'data'>, clocks: Clocks = {}): Promise<void> {
  const { now = new Date(), uptimeMs = process.uptime() * 1000 } = clocks;
  const start = Date.now();
  const beganMs = clocks.beganMs ?? (() => Date.now() - start);
  await ensureDeletedAppErase(now);
  // Apps that failed earlier today wait for tomorrow.
  const failed: string[] = Array.isArray(job.data?.failed) ? job.data.failed.filter((id: unknown) => typeof id === 'string') : [];
  if (uptimeMs < HOUR_MS) {
    // Its key is the hour it runs in, so a restart before then gives it another one.
    await runAgain(`after-start:${new Date(now.getTime() + HOUR_MS).toISOString().slice(0, 13)}`, HOUR_MS, { failed });
    return;
  }
  // Its key is the time it runs at, so asking twice queues it once.
  const runLater = () => runAgain(`more:${new Date(now.getTime() + NEXT_PART_MS).toISOString().slice(0, 15)}`, NEXT_PART_MS, { failed });
  let erased = 0;
  for (const app of await dueDeletedApps()) {
    if (failed.includes(app.id)) continue;
    if (beganMs() >= BEGIN_WITHIN_MS) {
      await runLater();
      break;
    }
    try {
      if (await eraseDeletedApp(app)) erased += 1;
    } catch {
      failed.push(app.id);
      console.warn('[deleted-app-erase] A deleted app could not be erased; it stays deleted and is tried again tomorrow');
    }
  }
  let setsLeft = false;
  try {
    setsLeft = await eraseLeftOverSets(() => beganMs() < BEGIN_WITHIN_MS);
  } catch {
    console.warn('[deleted-app-erase] Emptied sets of links of erased apps could not be deleted; the next run tries again');
  }
  if (setsLeft) await runLater();
  if (erased > 0) console.log('[deleted-app-erase] Erased <redacted> deleted app(s)');
}
