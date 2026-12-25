// How an event repeats, as the calendar shows and saves it. The API works the
// dates out (apps/api/src/lib/event-repeat.ts): each date in the calendar is
// an entry with the event's id and its own `event_date`.
import type { CalEvent } from './calendar';

export type RepeatFrequency = 'daily' | 'weekly' | 'monthly';
export type EventRepeat = { frequency: RepeatFrequency; timezone: string; until: string | null; count: number | null; skipped: string[] };
export const MAX_REPEAT_COUNT = 365;

export const REPEAT_LABEL: Record<RepeatFrequency, string> = { daily: 'Every day', weekly: 'Every week', monthly: 'Every month' };

/** "Jun 1, 2026" or, without the year, "Jun 1", of a day rather than an instant. */
export const shortDay = (day: string, year = true): string =>
  new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' as const } : {}), timeZone: 'UTC' }).format(new Date(day));

/** The day (YYYY-MM-DD) an instant is on in a time zone. */
export const dayInZone = (instant: string, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant));

export function repeatOf(event: Pick<CalEvent, 'metadata'>): EventRepeat | null {
  const repeat = event.metadata?.repeat;
  return repeat && typeof repeat === 'object' && repeat.frequency in REPEAT_LABEL ? repeat : null;
}

/** "Every week", "Every week until Jun 1, 2026", "Every month, 10 times". */
export function repeatSummary(repeat: EventRepeat): string {
  const label = REPEAT_LABEL[repeat.frequency];
  if (repeat.until) return `${label} until ${shortDay(repeat.until)}`;
  if (repeat.count) return `${label}, ${repeat.count === 1 ? 'once' : `${repeat.count} times`}`;
  return label;
}

const DEFT_FIELDS = ['start', 'end', 'location', 'attendees', 'hangoutLink', 'status', 'allDay', 'repeat'];
/** An accepted invitation keeps the rhythm its sender gave it. Only an event made in Deft can repeat: it has no other fields. */
export const canRepeat = (event: Pick<CalEvent, 'metadata'>): boolean =>
  Object.keys(event.metadata ?? {}).every((key) => DEFT_FIELDS.includes(key));

/** One entry of the calendar: an event, or one date of it. */
export const eventKey = (event: Pick<CalEvent, 'id' | 'event_date'>): string => event.event_date ? `${event.id}#${event.event_date}` : event.id;

/** The event as a whole, as the edit form changes it: a repeating event with its first date. */
export function wholeEvent(event: CalEvent): CalEvent {
  if (!event.series) return event;
  return { ...event, timestamp: event.series.start, metadata: { ...event.metadata, start: event.series.start, end: event.series.end } };
}

/** What the form holds. `ends` keeps the choice while its field is empty. */
export type RepeatForm = { frequency: RepeatFrequency | 'none'; ends: 'never' | 'until' | 'count'; until: string; count: string };

export function repeatForm(repeat: EventRepeat | null): RepeatForm {
  return {
    frequency: repeat?.frequency ?? 'none',
    ends: repeat?.until ? 'until' : repeat?.count ? 'count' : 'never',
    until: repeat?.until ?? '',
    count: String(repeat?.count ?? 10),
  };
}

/** What is saved, or what is still wrong. `date` is the first date, in the time zone of the series. */
export function repeatToSave(form: RepeatForm, date: string, timezone: string):
  { repeat: { frequency: RepeatFrequency; until: string | null; count: number | null; timezone: string } | null } | { error: string } {
  if (form.frequency === 'none') return { repeat: null };
  if (form.ends === 'until' && !form.until) return { error: 'Choose the last date' };
  if (form.ends === 'until' && form.until < date) return { error: 'The last date must not be before the first' };
  const count = Number(form.count);
  if (form.ends === 'count' && !(Number.isInteger(count) && count >= 1 && count <= MAX_REPEAT_COUNT)) return { error: `Choose a number of times from 1 to ${MAX_REPEAT_COUNT}` };
  return { repeat: { frequency: form.frequency, until: form.ends === 'until' ? form.until : null, count: form.ends === 'count' ? count : null, timezone } };
}

/** A day that not every month has. */
export const isLateMonthDay = (date: string): boolean => Number(date.slice(8, 10)) > 28;
