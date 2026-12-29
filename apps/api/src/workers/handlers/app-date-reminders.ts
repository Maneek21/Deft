import { sendDueAppReminders } from '../../lib/app-date-reminders.js';

/** Queued by the upkeep tick every quarter hour while a reminder of an app is on (workers/index.ts ON_DEMAND_SCANS). */
export async function handleAppDateReminders(): Promise<void> {
  await sendDueAppReminders();
}
