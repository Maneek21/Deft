/**
 * What `/remind <when> <what>` means: when it fires, and the words it keeps.
 * The chat's command and the palette's "Set reminder" both read it here.
 *
 * - "30m", "2 hours", "1h30m", with or without "in": that long from now.
 * - "tomorrow", "tomorrow 9am", "9am tomorrow", "today at 15:30", "3:30 p.m.", "tomorrow noon": wall time in the person's profile time zone.
 *   "tomorrow" alone is 9 AM. A clock time alone is the next time the clock shows it.
 * - What is typed after the time is the text. A comma, full stop, colon or dash between them is dropped.
 * - Only what looks like more of the time ("1h 30", "tomorrow 3", "tomorrow morning", "3pm - 4pm") makes it unclear.
 * - That, and anything else, is not a time: nothing is set, and the person is told what works.
 */
import type { api as ApiClient } from './api';
import { dateKeyInUserTimezone, getUserTimezone, userWallTimeToIso } from './time';

export const REMINDER_HELP = 'When? Try "/remind 30m check email" or "/remind tomorrow 9am check email".';
export const REMINDER_UNCLEAR = 'That time is not clear. Try "/remind 1h30m check email" or "/remind tomorrow 3pm check email".';
const PAST = 'That time has already passed. Try a later one.';
const SKIPPED = 'The clocks change then, so that time does not exist. Try another one.';

export type ReminderCommand = { ok: true; at: Date; text: string } | { ok: false; message: string };

const HOURS = String.raw`(\d+)\s*(?:hours?|hrs?|h)`;
const MINUTES = String.raw`(\d+)\s*(?:minutes?|mins?|m)`;
const CLOCK = String.raw`(?:(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?|(\d{1,2}):(\d{2})|(noon))`;
const END = String.raw`(?=[\s,.;:…–—-]|$)`;

// "30m." and "1h 30 min." are not read: a full stop after a duration may shorten its unit.
const DURATION = new RegExp(String.raw`^(?:in\s+)?(?:${HOURS}(?:\s*${MINUTES})?|${MINUTES})(?!\.)${END}`, 'i');
const DAY_FIRST = new RegExp(String.raw`^(today|tomorrow)(?:(?:\s*,\s*|\s+)(?:at\s+)?${CLOCK}${END})?${END}`, 'i');
const CLOCK_FIRST = new RegExp(String.raw`^(?:at\s+)?${CLOCK}(?:(?:\s*,\s*|\s+)(today|tomorrow)${END})?${END}`, 'i');

/** The sign between the time and the text. After a space it stands alone, or is a dash or a comma: ":smile:" is text, and so is a list on the next line. */
const SIGN = /^(?:[,.;:…]+|[–—-]+|[^\S\n]+(?:[,.;:…–—-]+(?=\s|$)|[,–—-](?=\p{L})))/u;
/** "3pm:30", "9am-10am" or "noon-ish": the time goes on after its sign. */
const GOES_ON = /^(?:[,.;:…–—-]+\d|-\p{L})/u;
/** "3pm - 4pm" or "3pm - tomorrow". */
const RANGE = /^\s*[–—-]+\s*(?:\d{1,2}(?::\d{2}|\s*[ap]\.?m)|noon|today|tomorrow)(?![\p{L}\d'’])/iu;

const ALONE = String.raw`\d{1,2}(?=\s|$|[,.;:…–—?!)-]+(?:\s|$)|[,.;:…–—]\p{L})`;
const AND = String.raw`^(?:(?:and|&|\+)\s*)?`;
/** After any duration, a number with a unit: "5m 30s", "1 hour and 30 minutes". Or "1 hour and a half". */
const MORE_UNITS = new RegExp(String.raw`${AND}\d+(?:[.,]\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?!\p{L}|-\p{L})|^and\s+a\s+(?:half|quarter)(?!\p{L})`, 'iu');
/** After hours alone, a number that may be the minutes: "1h 30". */
const MORE_MINUTES = new RegExp(AND + ALONE, 'iu');
/** After a day, a time we cannot read: "tomorrow 9", "tomorrow 9.30", "tomorrow 9-10", "tomorrow 0730", "tomorrow morning". */
const UNREAD_CLOCK = new RegExp(String.raw`^(?:at\s+|in\s+the\s+)?(?:${ALONE}|\d{1,2}[.:h]\d{2}(?!\d)|\d{1,2}[–—-]\d|\d{1,2}[ap](?:\.?m)?(?![\p{L}\d-])|0\d{3}(?!\d)|noon|(?:(?:early|late|mid)[\s-]*)?(?:midday|midnight|morning|afternoon|evening|night)(?!\p{L}))`, 'iu');
/** After a 24-hour time, a half of the day standing alone ("3:30 p. m."), noon or midnight: it says two things. "p.s." is text. */
const UNREAD_HALF = /^(?:[ap]\s*\.?\s*m|[ap]\.|p|noon|midnight)(?=[,.;:…–—-]*(?:\s|$))/i;

/** "HH:mm" for the parts of a CLOCK match, or null for a time no clock shows. */
function clockTime([hour12, minute12, half, hour24, minute24, noon]: Array<string | undefined>): string | null {
  if (noon) return '12:00';
  let hour = Number(hour12 ?? hour24);
  const minute = Number(minute12 ?? minute24 ?? 0);
  if (minute > 59) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
  } else if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function dayKey(now: Date, day: 'today' | 'tomorrow'): string {
  const today = dateKeyInUserTimezone(now);
  if (day === 'today') return today;
  const next = new Date(today);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/** What follows the time: whether the time itself goes on there, and the text without the sign in front. */
function afterTime(rest: string): { goesOn: boolean; text: string } {
  return { goesOn: GOES_ON.test(rest) || RANGE.test(rest), text: rest.replace(SIGN, '').trim() };
}

export function readReminder(args: string, now: Date = new Date()): ReminderCommand {
  const typed = args.trim();
  const unread: ReminderCommand = { ok: false, message: REMINDER_HELP };
  const unclear: ReminderCommand = { ok: false, message: REMINDER_UNCLEAR };

  const duration = DURATION.exec(typed);
  if (duration) {
    const minutes = Number(duration[1] ?? 0) * 60 + Number(duration[2] ?? duration[3] ?? 0);
    const at = new Date(now.getTime() + minutes * 60_000);
    if (minutes <= 0 || Number.isNaN(at.getTime())) return unread;
    const { goesOn, text } = afterTime(typed.slice(duration[0].length));
    const hoursAlone = duration[2] === undefined && duration[3] === undefined;
    if (goesOn || MORE_UNITS.test(text) || (hoursAlone && MORE_MINUTES.test(text))) return unclear;
    return { ok: true, at, text: text || 'Reminder' };
  }

  const dayFirst = DAY_FIRST.exec(typed);
  const match = dayFirst ?? CLOCK_FIRST.exec(typed);
  if (!match) return unread;
  const day = (dayFirst ? match[1] : match[7])?.toLowerCase() as 'today' | 'tomorrow' | undefined;
  const parts = dayFirst ? match.slice(2, 8) : match.slice(1, 7);
  const hasClock = parts.some((part) => part !== undefined);
  const time = hasClock ? clockTime(parts) : '09:00';
  if (!time) return unread;
  const { goesOn, text } = afterTime(typed.slice(match[0].length));
  if (goesOn || (!hasClock && UNREAD_CLOCK.test(text))) return unclear;
  // Hours and minutes without am or pm.
  if (parts[3] !== undefined && UNREAD_HALF.test(text)) return unclear;
  if (!hasClock && day === 'today') return unread;

  // A clock time without a day is the next one: today's, or tomorrow's once it has passed or if today skips it.
  let skipped = false;
  for (const each of day ? [day] : ['today', 'tomorrow'] as const) {
    try {
      const at = new Date(userWallTimeToIso(dayKey(now, each), time));
      if (at > now) return { ok: true, at, text: text || 'Reminder' };
      skipped = false;
    } catch {
      skipped = true;
    }
  }
  return { ok: false, message: skipped ? SKIPPED : PAST };
}

/** What the person is told once it is set: the day and the time, in their own time zone. */
export function reminderSetNotice(at: Date, text: string, now: Date = new Date()): string {
  const otherYear = dateKeyInUserTimezone(at).slice(0, 4) !== dateKeyInUserTimezone(now).slice(0, 4);
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...options, timeZone: getUserTimezone() }).format(at);
  const day = format({ weekday: 'long', month: 'short', day: 'numeric', ...(otherYear ? { year: 'numeric' } : {}) });
  return `Reminder set for ${day} at ${format({ hour: 'numeric', minute: '2-digit' })}: "${text}"`;
}

/**
 * Read "<when> <text>" and POST the reminder: the
 * chat's /remind and the palette's "Set reminder". Resolves to what to tell the
 * person; throws, with nothing set, when the time is not understood or the
 * server refuses. `command` is what its examples have in front.
 */
export async function createReminderFromArgs(api: Pick<typeof ApiClient, 'post'>, args: string, command: string = '/remind '): Promise<string> {
  const reminder = readReminder(args);
  if (!reminder.ok) throw new Error(reminder.message.replaceAll('/remind ', command));
  const response = await api.post('/api/reminders', { content: reminder.text, remind_at: reminder.at.toISOString() });
  if (!response.ok) {
    // A refusal (the workspace's reminder limit) says why, in the server's words.
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(body && typeof body.error === 'string' && body.error.trim() ? body.error : 'Failed to set reminder');
  }
  return reminderSetNotice(reminder.at, reminder.text);
}
