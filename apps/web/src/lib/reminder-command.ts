/**
 * What `/remind <when> <what>` means: when it fires, and the words it keeps.
 * The chat's command and the palette's "Set reminder" both read it here.
 *
 * - "30m", "2 hours", "1h30m", with or without "in": that long from now.
 * - "tomorrow", "tomorrow 9am", "9am tomorrow", "today at 15:30", "3:30 p.m.", "tomorrow noon": wall time in the person's profile time zone.
 *   "tomorrow" alone is 9 AM. A clock time alone is the next time the clock shows it.
 * - A number or half of a day left beside the time ("1h 30", "tomorrow 3") makes it unclear.
 * - That, and anything else, is not a time: nothing is set, and the person is told what works.
 */
import type { api as ApiClient } from './api';
import { dateKeyInUserTimezone, getUserTimezone, userWallTimeToIso } from './time';

export const REMINDER_HELP = 'When? Try "/remind 30m check email" or "/remind tomorrow 9am check email".';
const PAST = 'That time has already passed. Try a later one.';
const SKIPPED = 'The clocks change then, so that time does not exist. Try another one.';

export type ReminderCommand = { ok: true; at: Date; text: string } | { ok: false; message: string };

const HOURS = String.raw`(\d+)\s*(?:hours?|hrs?|h)`;
const MINUTES = String.raw`(\d+)\s*(?:minutes?|mins?|m)`;
const CLOCK = String.raw`(?:(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?|(\d{1,2}):(\d{2})|(noon))`;
const END = String.raw`(?=\s|$)`;

const DURATION = new RegExp(String.raw`^(?:in\s+)?(?:${HOURS}(?:\s*${MINUTES})?|${MINUTES})${END}`, 'i');
const DAY_FIRST = new RegExp(String.raw`^(today|tomorrow)(?:\s+(?:at\s+)?${CLOCK})?${END}`, 'i');
const CLOCK_FIRST = new RegExp(String.raw`^(?:at\s+)?${CLOCK}(?:\s+(today|tomorrow))?${END}`, 'i');
/** "tomorrow 9", "tomorrow at 9.30am" or "tomorrow at midnight": a time may be meant, and it is not one we can read. */
const UNREAD_CLOCK = /^\s+(?:at\s+)?(?:\d|midnight\b)/i;
/** "3:30 p. m." or "12:00 midnight": a 24-hour time with a half of the day after it says two things. */
const UNREAD_HALF = /^\s*(?:[ap]\s*\.?\s*m\b|[ap]\.|p\b|noon\b|midnight\b)/i;
/** "1h 30" or "1 hour and 30 minutes": the number may be part of the time. */
const UNREAD_DURATION = /^\s+(?:and\s+)?\d/i;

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

export function readReminder(args: string, now: Date = new Date()): ReminderCommand {
  const typed = args.trim();
  const found = (at: Date, length: number): ReminderCommand => ({ ok: true, at, text: typed.slice(length).trim() || 'Reminder' });
  const unread: ReminderCommand = { ok: false, message: REMINDER_HELP };

  const duration = DURATION.exec(typed);
  if (duration) {
    const minutes = Number(duration[1] ?? 0) * 60 + Number(duration[2] ?? duration[3] ?? 0);
    const at = new Date(now.getTime() + minutes * 60_000);
    const clear = !UNREAD_DURATION.test(typed.slice(duration[0].length));
    return clear && minutes > 0 && !Number.isNaN(at.getTime()) ? found(at, duration[0].length) : unread;
  }

  const dayFirst = DAY_FIRST.exec(typed);
  const match = dayFirst ?? CLOCK_FIRST.exec(typed);
  if (!match) return unread;
  const day = (dayFirst ? match[1] : match[7])?.toLowerCase() as 'today' | 'tomorrow' | undefined;
  const parts = dayFirst ? match.slice(2, 8) : match.slice(1, 7);
  const hasClock = parts.some((part) => part !== undefined);
  const rest = typed.slice(match[0].length);
  if (!hasClock && (day === 'today' || UNREAD_CLOCK.test(rest))) return unread;
  // Hours and minutes without am or pm.
  if (parts[3] !== undefined && UNREAD_HALF.test(rest)) return unread;
  const time = hasClock ? clockTime(parts) : '09:00';
  if (!time) return unread;

  // A clock time without a day is the next one: today's, or tomorrow's once it has passed or if today skips it.
  let skipped = false;
  for (const each of day ? [day] : ['today', 'tomorrow'] as const) {
    try {
      const at = new Date(userWallTimeToIso(dayKey(now, each), time));
      if (at > now) return found(at, match[0].length);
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
 * server refuses.
 */
export async function createReminderFromArgs(api: Pick<typeof ApiClient, 'post'>, args: string, help: string = REMINDER_HELP): Promise<string> {
  const reminder = readReminder(args);
  if (!reminder.ok) throw new Error(reminder.message === REMINDER_HELP ? help : reminder.message);
  const response = await api.post('/api/reminders', { content: reminder.text, remind_at: reminder.at.toISOString() });
  if (!response.ok) {
    // A refusal (the workspace's reminder limit) says why, in the server's words.
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(body && typeof body.error === 'string' && body.error.trim() ? body.error : 'Failed to set reminder');
  }
  return reminderSetNotice(reminder.at, reminder.text);
}
