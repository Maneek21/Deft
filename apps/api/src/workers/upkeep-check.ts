// One read, every upkeep tick (workers/index.ts runStaleMaintenance), of which upkeep has
// something to do. Each condition is the one its own pass selects by, so a
// pass that is skipped would have found nothing.
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../lib/db.js';
import { reminderIsOnSql } from '../lib/app-date-reminder-marks.js';
import { appAutomationScanDatabase } from '../lib/app-automation-scan-db.js';
import { APP_AUTOMATION_SCAN_CRON, appAutomationsToScanSql } from '../lib/app-automation-scan-progress.js';
import { APP_AUTOMATIONS_ENABLED } from '../lib/env.js';
import { MISSED_MAIL_CRON_KEY, missedMailDue } from '../lib/missed-mail.js';
import { staleJobSql } from '../lib/queues.js';
import { cronTriggerDue, TRIGGER_DISPATCH_CRON_KEY } from './handlers/trigger-dispatch.js';

export type UpkeepDue = {
  /** A running job whose lease ended. */
  staleJobs: boolean;
  /** A recurring job with no pending or running occurrence. */
  recurringJobs: boolean;
  privateState: boolean;
  appRuns: boolean;
  approvals: boolean;
  // The on-demand scans below: something to do, and none of that scan
  // pending or running (one whose worker is gone counts as neither).
  cronTriggers: boolean;
  calendarFeeds: boolean;
  githubConnections: boolean;
  appKnowledge: boolean;
  missedMail: boolean;
  agentSchedules: boolean;
  appDateReminders: boolean;
  /** The same for the App automation scan, and also when one was lost with its worker. */
  automations: boolean;
};

/** The active-occurrence key of each on-demand scan (workers/index.ts ON_DEMAND_SCANS). */
export const SCAN_CRON_KEYS = {
  cronTriggers: TRIGGER_DISPATCH_CRON_KEY,
  calendarFeeds: 'cron:ics-sync',
  githubConnections: 'cron:github-sync-scan',
  appKnowledge: 'cron:app-integration-knowledge-repair',
  missedMail: MISSED_MAIL_CRON_KEY,
  agentSchedules: 'cron:agent-schedule-scan',
  appDateReminders: 'cron:app-date-reminders',
} as const;

export type RecurringKeys = {
  /** Active (pending or running) under this cron key. */
  cron: readonly string[];
  /** Queued once under this dedupe key (a day's run), whatever became of it. */
  dedupe: readonly string[];
};

function missingKeys(keys: readonly string[], present: (key: SQL) => SQL): SQL {
  if (keys.length === 0) return sql`false`;
  return sql`EXISTS (SELECT 1 FROM unnest(ARRAY[${sql.join(keys.map((key) => sql`${key}::text`), sql`, `)}]::text[]) AS wanted(key)
    WHERE NOT EXISTS (SELECT 1 FROM job_queue WHERE ${present(sql`wanted.key`)}))`;
}

/** No scan pending, and none running that a worker still holds. */
function noScanActive(cronKey: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM job_queue
    WHERE cron_key = ${cronKey} AND status IN ('pending', 'running') AND NOT (${staleJobSql()}))`;
}

/**
 * Whether the App automation scan goes on after this completed one: there is
 * something to scan, or it did not finish its pass (the next scan would start
 * from its position, however much later). Yes when that cannot be read (its
 * own short limits).
 */
export async function appAutomationScanGoesOn(completedJobId: string): Promise<boolean> {
  if (!APP_AUTOMATIONS_ENABLED) return false;
  try {
    return await appAutomationScanDatabase().transaction(async (tx) =>
      (await tx.execute<{ found: boolean }>(sql`SELECT (${appAutomationsToScanSql()} OR NOT EXISTS (SELECT 1 FROM job_queue
        WHERE id = ${completedJobId} AND data->'automation_scan'->'complete' = 'true'::jsonb)) AS found`)).rows[0]?.found ?? true);
  } catch {
    return true;
  }
}

/** Every table it names must be free within the first, and the read done within the second. */
const UPKEEP_CHECK_LOCK_MS = 250;
const UPKEEP_CHECK_STATEMENT_MS = 1_500;

type UpkeepModules = {
  privateState: typeof import('../lib/app-private-state-retention.js');
  appRuns: typeof import('../lib/app-run-maintenance.js');
  approvals: typeof import('../routes/agent.js');
  calendar: typeof import('./handlers/ics-sync.js');
  github: typeof import('./handlers/github-sync-schedule.js');
  schedules: typeof import('../lib/agent-schedules.js');
};

let cachedModules: UpkeepModules | null = null;
let cachedQueryKey = '';
let cachedQueryText = '';
const dialect = new PgDialect();

async function loadUpkeepModules(): Promise<UpkeepModules> {
  if (cachedModules) return cachedModules;
  const [privateState, appRuns, approvals, calendar, github, schedules] = await Promise.all([
    import('../lib/app-private-state-retention.js'),
    import('../lib/app-run-maintenance.js'),
    import('../routes/agent.js'),
    import('./handlers/ics-sync.js'),
    import('./handlers/github-sync-schedule.js'),
    import('../lib/agent-schedules.js'),
  ]);
  cachedModules = { privateState, appRuns, approvals, calendar, github, schedules };
  return cachedModules;
}

/**
 * Throws when the read fails or takes too long; every pass then runs on its own.
 * PostgreSQL itself ends a slow read, so none is left running on the ordinary
 * pool. The limits and the read go as one message: one round trip, one implicit
 * transaction, over (also when it fails) once this settles. Compiled text is
 * memoized by its dynamic key tuple and uses unnest(ARRAY[...]) so query shape
 * stays stable for planner reuse.
 */
export async function checkUpkeep(recurring: RecurringKeys): Promise<UpkeepDue> {
  const { privateState, appRuns, approvals, calendar, github, schedules } = await loadUpkeepModules();
  const githubIntervalMs = github.githubSyncIntervalMs();
  const triggersDue = cronTriggerDue();
  const mailDue = missedMailDue();
  const queryKey = JSON.stringify([
    recurring.cron,
    recurring.dedupe,
    triggersDue,
    mailDue,
    githubIntervalMs,
    APP_AUTOMATIONS_ENABLED,
  ]);
  if (queryKey !== cachedQueryKey) {
    const look = sql`SELECT
      EXISTS (SELECT 1 FROM job_queue WHERE ${staleJobSql()}) AS "staleJobs",
      (${missingKeys(recurring.cron, (key) => sql`cron_key = ${key} AND status IN ('pending', 'running')`)}
        OR ${missingKeys(recurring.dedupe, (key) => sql`COALESCE(org_id, '') = '' AND dedupe_key = ${key}`)}) AS "recurringJobs",
      ${privateState.expiredPrivateAppStateSql()} AS "privateState",
      ${appRuns.appRunRecoveryDueSql()} AS "appRuns",
      ${approvals.interruptedApprovalsDueSql()} AS "approvals",
      ${triggersDue ? noScanActive(SCAN_CRON_KEYS.cronTriggers) : sql`false`} AS "cronTriggers",
      (${noScanActive(SCAN_CRON_KEYS.calendarFeeds)}
        AND EXISTS (SELECT 1 FROM ics_subscriptions WHERE ${calendar.calendarFeedDueSql()})) AS "calendarFeeds",
      ${githubIntervalMs > 0 ? sql`(${noScanActive(SCAN_CRON_KEYS.githubConnections)}
        AND EXISTS (${github.dueGitHubConnectionsSql(githubIntervalMs)}))` : sql`false`} AS "githubConnections",
      (${noScanActive(SCAN_CRON_KEYS.appKnowledge)}
        AND EXISTS (SELECT 1 FROM app_integration_capture_policies WHERE enabled)) AS "appKnowledge",
      ${mailDue ? sql`(${noScanActive(SCAN_CRON_KEYS.missedMail)}
        AND EXISTS (SELECT 1 FROM user_mail WHERE confirmed_email IS NOT NULL))` : sql`false`} AS "missedMail",
      (${noScanActive(SCAN_CRON_KEYS.agentSchedules)} AND ${schedules.schedulesDueSql()}) AS "agentSchedules",
      (${noScanActive(SCAN_CRON_KEYS.appDateReminders)} AND ${reminderIsOnSql}) AS "appDateReminders",
      ${APP_AUTOMATIONS_ENABLED ? sql`(EXISTS (SELECT 1 FROM job_queue WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND ${staleJobSql()})
        OR (${noScanActive(APP_AUTOMATION_SCAN_CRON)} AND (
          EXISTS (SELECT 1 FROM app_automation_definitions WHERE state = 'active' AND valid_from <= now() AND valid_until > now())
          OR EXISTS (SELECT 1 FROM app_automation_fires WHERE state IN ('pending', 'claimed'))
        )))` : sql`false`} AS "automations"`;
    cachedQueryText = dialect.sqlToQuery(sql`SET TRANSACTION READ ONLY;
      SET LOCAL lock_timeout = ${UPKEEP_CHECK_LOCK_MS};
      SET LOCAL statement_timeout = ${UPKEEP_CHECK_STATEMENT_MS};
      ${look}`.inlineParams()).sql;
    cachedQueryKey = queryKey;
  }
  const results = await db.$client.query(cachedQueryText) as unknown as Array<{ rows: UpkeepDue[] }>;
  const due = results.at(-1)?.rows[0];
  if (!due) throw new Error('Upkeep check returned nothing');
  return due;
}
