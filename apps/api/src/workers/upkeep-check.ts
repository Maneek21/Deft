// One read, every upkeep tick (workers/index.ts runStaleMaintenance), of which upkeep has
// something to do. Each condition is the one its own pass selects by, so a
// pass that is skipped would have found nothing.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { appAutomationScanDatabase } from '../lib/app-automation-scan-db.js';
import { APP_AUTOMATION_SCAN_CRON, appAutomationsToScanSql } from '../lib/app-automation-scan-progress.js';
import { staleJobSql } from '../lib/queues.js';

export type UpkeepDue = {
  /** A running job whose lease ended. */
  staleJobs: boolean;
  /** A recurring job with no pending or running occurrence. */
  recurringJobs: boolean;
  privateState: boolean;
  appRuns: boolean;
  approvals: boolean;
  calendarFeeds: boolean;
  githubConnections: boolean;
  appKnowledge: boolean;
  /** App automations to scan, and no scan pending or running. */
  automations: boolean;
};

export type RecurringKeys = {
  /** Active (pending or running) under this cron key. */
  cron: readonly string[];
  /** Queued once under this dedupe key (a day's run), whatever became of it. */
  dedupe: readonly string[];
};

function missingKeys(keys: readonly string[], present: (key: SQL) => SQL): SQL {
  if (keys.length === 0) return sql`false`;
  return sql`EXISTS (SELECT 1 FROM (VALUES ${sql.join(keys.map((key) => sql`(${key}::text)`), sql`, `)}) AS wanted(key)
    WHERE NOT EXISTS (SELECT 1 FROM job_queue WHERE ${present(sql`wanted.key`)}))`;
}

/** Whether an App automation scan has a reason to run again; yes when that cannot be read (its own short limits). */
export async function appAutomationsToScan(): Promise<boolean> {
  try {
    return await appAutomationScanDatabase().transaction(async (tx) =>
      (await tx.execute<{ found: boolean }>(sql`SELECT ${appAutomationsToScanSql()} AS found`)).rows[0]?.found ?? true);
  } catch {
    return true;
  }
}

/** The read waits for any table it names: past this, every pass runs on its own instead. */
const UPKEEP_CHECK_TIMEOUT_MS = 2_000;

/** checkUpkeep, or null when it fails or takes too long. */
export async function checkUpkeepInTime(recurring: RecurringKeys, timeoutMs = UPKEEP_CHECK_TIMEOUT_MS): Promise<UpkeepDue | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([checkUpkeep(recurring).catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkUpkeep(recurring: RecurringKeys): Promise<UpkeepDue> {
  const [privateState, appRuns, approvals, calendar, github] = await Promise.all([
    import('../lib/app-private-state-retention.js'),
    import('../lib/app-run-maintenance.js'),
    import('../routes/agent.js'),
    import('./handlers/ics-sync.js'),
    import('./handlers/github-sync-schedule.js'),
  ]);
  const githubIntervalMs = github.githubSyncIntervalMs();
  const { rows: [due] } = await db.execute<UpkeepDue>(sql`SELECT
    EXISTS (SELECT 1 FROM job_queue WHERE ${staleJobSql()}) AS "staleJobs",
    (${missingKeys(recurring.cron, (key) => sql`cron_key = ${key} AND status IN ('pending', 'running')`)}
      OR ${missingKeys(recurring.dedupe, (key) => sql`COALESCE(org_id, '') = '' AND dedupe_key = ${key}`)}) AS "recurringJobs",
    ${privateState.expiredPrivateAppStateSql()} AS "privateState",
    ${appRuns.appRunRecoveryDueSql()} AS "appRuns",
    ${approvals.interruptedApprovalsDueSql()} AS "approvals",
    EXISTS (SELECT 1 FROM ics_subscriptions WHERE ${calendar.calendarFeedDueSql()}) AS "calendarFeeds",
    ${githubIntervalMs > 0 ? sql`EXISTS (${github.dueGitHubConnectionsSql(githubIntervalMs)})` : sql`false`} AS "githubConnections",
    EXISTS (SELECT 1 FROM app_integration_capture_policies WHERE enabled) AS "appKnowledge",
    (${appAutomationsToScanSql()} AND NOT EXISTS (SELECT 1 FROM job_queue
      WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status IN ('pending', 'running'))) AS "automations"
  `);
  if (!due) throw new Error('Upkeep check returned nothing');
  return due;
}
