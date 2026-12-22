import { dateKeyInUserTimezone, userWallTimeToIso } from './time';

/** The times offered for "Remind me" on a message, the same list in the laptop menu and the phone sheet. */
export type ReminderChoice = { label: string; minutes: number | null };

export const REMINDER_CHOICES: readonly ReminderChoice[] = [
  { label: 'In 20 minutes', minutes: 20 },
  { label: 'In 1 hour', minutes: 60 },
  { label: 'In 3 hours', minutes: 180 },
  { label: 'Tomorrow 9 AM', minutes: null },
];

/** When a choice fires: that many minutes from now, or 9:00 tomorrow in the person's own time zone. */
export function reminderTime(choice: ReminderChoice, now: Date = new Date()): Date {
  if (choice.minutes !== null) return new Date(now.getTime() + choice.minutes * 60000);
  // Advance the calendar date before resolving the offset at tomorrow's 9 AM.
  const tomorrow = new Date(dateKeyInUserTimezone(now));
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  return new Date(userWallTimeToIso(tomorrow.toISOString().slice(0, 10), '09:00'));
}
