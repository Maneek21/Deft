// Whom a reminder of an app told about which record's date
// (app-date-reminders.ts). Apart from that file, since the App service and
// the upkeep check use these and that file uses the App service.
import { sql } from 'drizzle-orm';
import { db } from './db.js';

type Executor = Pick<typeof db, 'execute'>;

/** Some app that is on has a reminder that is on. */
export const reminderIsOnSql = sql`EXISTS (SELECT 1 FROM app_date_reminders waiting
  JOIN module_installations waiting_app ON waiting_app.id = waiting.installation_id AND waiting_app.org_id = waiting.org_id
  WHERE waiting.is_on AND waiting_app.is_enabled AND NOT waiting_app.is_deleted)`;

/**
 * When `from` is merged into `to`: whom was told about a date of `from` counts
 * as told about that date of `to`. `from` keeps its marks as well, since an
 * absorbed record can be restored.
 */
export async function carryReminderMarks(tx: Executor, of: { orgId: string; installationId: string; from: string; to: string }): Promise<void> {
  await tx.execute(sql`INSERT INTO app_date_reminder_marks (org_id, installation_id, reminder_id, record_id, record_date, user_id, told_on, created_at)
    SELECT told.org_id, told.installation_id, told.reminder_id, ${of.to}, told.record_date, told.user_id, told.told_on, told.created_at
    FROM app_date_reminder_marks told
    WHERE told.org_id = ${of.orgId} AND told.installation_id = ${of.installationId} AND told.record_id = ${of.from}
    ON CONFLICT DO NOTHING`);
}

/**
 * An app that is switched on again starts its reminders anew: with the next
 * 9:00, and with no date that passed meanwhile. Call it before the app is
 * switched on: the reminders of an app that is on already go on as they are.
 */
export async function restartReminders(tx: Executor, orgId: string, installationId: string): Promise<void> {
  // The app is held first, as every change of its reminders does.
  const { rows } = await tx.execute(sql`SELECT 1 FROM module_installations WHERE org_id = ${orgId} AND id = ${installationId} AND NOT is_enabled FOR UPDATE`);
  if (rows.length === 0) return;
  await tx.execute(sql`UPDATE app_date_reminders SET starts_at = ${new Date().toISOString()}::timestamp WHERE org_id = ${orgId} AND installation_id = ${installationId}`);
}

/** The apps of a workspace that have reminders, on or off. */
export async function appsWithReminders(orgId: string): Promise<Set<string>> {
  const { rows } = await db.execute(sql`SELECT DISTINCT installation_id FROM app_date_reminders WHERE org_id = ${orgId}`);
  return new Set(rows.map((row) => String(row.installation_id)));
}
