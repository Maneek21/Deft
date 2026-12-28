// The daily clean-up of old records: read notices and technical logs older
// than 12 months are deleted, and what reminders of apps noted of dates that
// passed 30 days ago. Only the tables of OLD_RECORDS below, each under
// its own condition; an unread notice stays whatever its age. Records of who
// did what (approvals, the audit log, the tool calls of agents) are not in the
// list: they stay. Deletes go in
// bounded batches, each its own statement, and a run stops after its batch
// budget (the next day's run continues). It keeps its days as
// document-history-retention.ts does: a job key for each UTC day, the next
// day scheduled first. Times are UTC wall time, as stored.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import type { JobData } from '../types.js';

export const OLD_RECORDS_RETENTION_JOB = 'old-records-retention';
const KEEP_MONTHS = 12;
/** The UTC hour the pass runs at, each day (an hour after the document history pass). */
const RUN_HOUR_UTC = 5;
/** Rows deleted per statement, and statements per table per run. */
const BATCH_SIZE = 1000;
const MAX_BATCHES = 20;

/**
 * What may be deleted, and when a row of it (`old`) may go. An old row that
 * still answers a question stays:
 * - a notice of a mention in a document's comment: editing the comment looks
 *   for it, so that nobody is told twice (lib/document-comments.ts);
 * - a notice about a question an agent has not answered: the same, whenever
 *   the state of the question is looked at again (lib/agent-delivery-line.ts);
 * - a notice of a room's message the person has not read in the room: without
 *   it the message counts as one more unread one (lib/room-notices.ts). Tags
 *   published by lib/native-mentions.ts have their own record of that;
 * - an agent's latest heartbeat turn of each outcome, which the next one is
 *   compared with (agent-employee-heartbeat.ts).
 */
const OLD_RECORDS: ReadonlyArray<{ table: string; /** What names a row that is locked, when there is no id. */ key?: 'ctid'; mayGo: (before: SQL, today: string) => SQL }> = [
  {
    table: 'notifications',
    mayGo: (before) => sql`old.is_read AND old.created_at < ${before} AND old.updated_at < ${before}
      AND NOT (old.type::text = 'document_mention' AND COALESCE(old.metadata ? 'comment_id', false))
      AND old.metadata->>'subtype' IS DISTINCT FROM 'agent_message_waiting'
      AND NOT (old.type = 'mention' AND NOT COALESCE(old.metadata ? 'native_mention_delivery_id', false) AND EXISTS (
        SELECT 1 FROM messages told JOIN space_members seat ON seat.space_id = told.space_id AND seat.user_id = old.user_id
        WHERE told.id = COALESCE(old.metadata->>'message_id', substring(old.link from '[?&]message=([^&#]+)')) AND told.org_id = old.org_id
          AND told.parent_id IS NULL AND (seat.last_read_at IS NULL OR seat.last_read_at < told.created_at)))`,
  },
  {
    table: 'agent_heartbeat_turns',
    mayGo: (before) => sql`old.fired_at < ${before} AND EXISTS (SELECT 1 FROM agent_heartbeat_turns later
      WHERE later.agent_employee_id = old.agent_employee_id AND later.outcome = old.outcome AND later.fired_at > old.fired_at)`,
  },
  {
    table: 'workflow_runs',
    mayGo: (before) => sql`old.executed_at < ${before} AND old.status IN ('success', 'failed')`,
  },
  {
    // Whom a reminder of an app told about a date (lib/app-date-reminders.ts): no reminder reaches back that far.
    table: 'app_date_reminder_marks',
    key: 'ctid',
    mayGo: (_before, today) => sql`old.record_date < ${today}::date - 30`,
  },
];

/** The job key of the run on `day`'s UTC date: `old-records-retention:2026-12-27`. */
export const oldRecordsRetentionKey = (day: Date): string => `${OLD_RECORDS_RETENTION_JOB}:${day.toISOString().slice(0, 10)}`;

/** The first run time strictly after `now`: RUN_HOUR_UTC on that day or the next. */
export function nextOldRecordsRetentionRun(now: Date): Date {
  const run = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR_UTC));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 1);
  return run;
}

/** Schedules the next day's run once (its day's key). */
export async function ensureOldRecordsRetention(now = new Date()): Promise<void> {
  const run = nextOldRecordsRetentionRun(now);
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, OLD_RECORDS_RETENTION_JOB, {}, {
    orgId: null, dedupeKey: oldRecordsRetentionKey(run), delay: run.getTime() - now.getTime(),
  });
}

/**
 * The pass as of `now`; `batchSize` and `maxBatches` bound each table's
 * deletes. Returns how many rows went, by table. The rows are locked before
 * they go, so one that changes at that moment (a room's notice taking a new
 * message) is looked at again or left for the next run.
 */
export async function deleteOldRecords(now: Date, { batchSize = BATCH_SIZE, maxBatches = MAX_BATCHES } = {}): Promise<Record<string, number>> {
  // The database takes the months off: a year before 29 February is 28 February there, and 1 March in JavaScript.
  const before = sql`(${now.toISOString()}::timestamp - ${`${KEEP_MONTHS} months`}::interval)`;
  const removed: Record<string, number> = {};
  for (const { table, key = 'id', mayGo } of OLD_RECORDS) {
    const name = sql.identifier(table), row = sql.identifier(key);
    removed[table] = 0;
    for (let n = 0; n < maxBatches; n += 1) {
      const result = await db.execute(sql`WITH doomed AS MATERIALIZED (
          SELECT old.${row} AS key FROM ${name} old WHERE ${mayGo(before, now.toISOString().slice(0, 10))}
          LIMIT ${batchSize} FOR UPDATE OF old SKIP LOCKED
        )
        DELETE FROM ${name} gone USING doomed WHERE gone.${row} = doomed.key`);
      const deleted = result.rowCount ?? 0;
      removed[table] += deleted;
      if (deleted < batchSize) break;
    }
  }
  return removed;
}

export async function handleOldRecordsRetention(_job: JobData): Promise<void> {
  const now = new Date();
  await ensureOldRecordsRetention(now);
  const removed = await deleteOldRecords(now);
  if (Object.values(removed).some((count) => count > 0)) console.log('[old-records-retention] Deleted <redacted> old record(s)');
}
