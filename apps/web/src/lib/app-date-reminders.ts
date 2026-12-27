// The words of a reminder for a date field of an app (apps/api/src/lib/app-date-reminders.ts).
import type { ModuleCollection, ModuleInstallation, ModuleManifest } from '@/lib/modules';

export type ReminderInput = {
  collection_key: string;
  date_field: string;
  days_before: number;
  recipient_field: string | null;
  recipient_user_id: string | null;
  stand_in_user_id: string | null;
  skip_field: string | null;
  skip_value: string | null;
};
export type NamesNow = { count: number; told: number; names: string[] };
export type Reminder = ReminderInput & {
  id: string;
  is_on: boolean;
  missing: Array<'records' | 'date' | 'person' | 'choice'>;
  recipient_gone: boolean;
  stand_in_gone: boolean;
  names_now: NamesNow;
};
export type ReminderPerson = { id: string; name: string };
export type ReminderList = { reminders: Reminder[]; people: ReminderPerson[]; max: number };

export const remindersPath = (slug: string) => `/api/modules/${encodeURIComponent(slug)}/date-reminders`;
export const remindersHref = (slug: string) => `/settings/apps/reminders/${encodeURIComponent(slug)}`;

export const dateFields = (collection: ModuleCollection | undefined) => collection?.fields.filter(({ type }) => type === 'date') ?? [];
export const personFields = (collection: ModuleCollection | undefined) => collection?.fields.filter(({ type, multiple }) => type === 'member' && !multiple) ?? [];
export const choiceFields = (collection: ModuleCollection | undefined) => collection?.fields.filter(({ type }) => type === 'single_select') ?? [];
/** The kinds of records of an app that have a date to remind of. */
export const datedCollections = (manifest: ModuleManifest) => manifest.collections.filter((collection) => dateFields(collection).length > 0);

/** Its reminders have a page: a record has a date, or there are reminders from when one had. */
export const hasRemindersPage = (module: ModuleInstallation) => module.hasDateReminders === true || datedCollections(module.manifest).length > 0;

/** What the answer to an update of an app, or to the look before it, says of reminders that it stopped or would stop, or nothing. */
export function stoppedRemindersText(answer: unknown, would = false): string {
  const stopped = (answer as { stopped_reminders?: unknown } | null)?.stopped_reminders;
  if (!Array.isArray(stopped) || stopped.length === 0) return '';
  return ` ${stopped.length === 1 ? 'A reminder' : `${stopped.length} reminders`} ${would ? 'will stop, because the app will no longer have' : 'stopped, because the app no longer has'} what ${stopped.length === 1 ? 'it needs' : 'they need'}: ${stopped.join('; ')}.`;
}

export function daysText(days: number, field: string): string {
  if (days === 0) return `On the day of ${field}`;
  return `${days} ${days === 1 ? 'day' : 'days'} before ${field}`;
}

/** "Vendors: 7 days before Renews on, remind whoever is in Owner. If there is nobody, remind Priya. Not when Status is Ended." */
export function reminderSentences(reminder: ReminderInput, manifest: ModuleManifest, people: ReminderPerson[]): { title: string; lines: string[] } {
  const collection = manifest.collections.find(({ key }) => key === reminder.collection_key);
  const label = (key: string) => collection?.fields.find((field) => field.key === key)?.label ?? 'a field that is gone';
  const name = (id: string | null) => people.find((person) => person.id === id)?.name ?? 'somebody who is gone';
  const who = reminder.recipient_field === null ? name(reminder.recipient_user_id) : `whoever is in ${label(reminder.recipient_field)}`;
  const skip = reminder.skip_field === null ? null : collection?.fields.find((field) => field.key === reminder.skip_field);
  const value = skip?.options.find((option) => option.value === reminder.skip_value)?.label ?? reminder.skip_value;
  return {
    title: `${collection?.name ?? 'Records that are gone'}: ${daysText(reminder.days_before, label(reminder.date_field)).replace(/^On/, 'on')}`,
    lines: [
      `Remind ${who}. If there is nobody, remind ${name(reminder.stand_in_user_id)}.`,
      ...(reminder.skip_field === null ? [] : [`Not when ${label(reminder.skip_field)} is ${value}.`]),
    ],
  };
}

export function namesNowText({ count, told, names }: NamesNow, would = false): string {
  const verb = would ? 'Would name' : 'Names';
  if (count === 0) return `${verb} no records now.`;
  const more = count - names.length;
  const list = `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  const said = told === 0 ? '' : told === count ? ' People were told already.' : ` People were told about ${told} already.`;
  return `${verb} ${count} ${count === 1 ? 'record' : 'records'} now: ${list}.${said}`;
}

const GONE = { records: 'these records', date: 'this date field', person: 'this person field', choice: 'this choice' } as const;

/** What an owner or admin has to see to, or nothing. */
export function reminderProblems(reminder: Reminder, canEdit = true): string[] {
  if (reminder.missing.length > 0) {
    return [`Stopped. The app no longer has ${reminder.missing.map((part) => GONE[part]).join(' and ')}. ${canEdit ? 'Edit this reminder, or delete it' : 'Delete this reminder'}.`];
  }
  return [
    ...(reminder.recipient_gone ? ['The chosen person can’t be reminded any more, so the other person is told. Choose somebody else.'] : []),
    ...(reminder.stand_in_gone ? ['The person to remind when there is nobody can’t be reminded any more, so an owner is told. Choose somebody else.'] : []),
  ];
}
