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
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow;
}

/** The names of the message actions that both the laptop menu and the phone sheet offer, so they never drift. */
export const SAVE_TO_KNOWLEDGE = 'Save to Knowledge';
/** A message with a file saves only its words; the name says so. */
export const SAVE_TEXT_TO_KNOWLEDGE = 'Save message text to Knowledge';
export const saveToKnowledgeLabel = (hasAttachments: boolean) => (hasAttachments ? SAVE_TEXT_TO_KNOWLEDGE : SAVE_TO_KNOWLEDGE);
