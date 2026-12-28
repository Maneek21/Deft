// Shared timezone-aware time formatting utilities for Deft.
// All functions accept an ISO string and format it in the user's timezone.
// Call setUserTimezone() once on login to configure.

// Module-level timezone — set once on login, defaults to browser's timezone
let userTimezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function setUserTimezone(tz: string): void {
  userTimezone = tz;
}

export function getUserTimezone(): string {
  return userTimezone;
}

/** The most formatters kept: one per set of options and time zone, and senders bring their own zones. */
const KEPT_FORMATTERS = 100;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** An English formatter, made once: making one takes far longer than using it. A zone the browser does not know throws. */
function formatter(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify(options);
  let kept = formatters.get(key);
  if (!kept) {
    kept = new Intl.DateTimeFormat('en-US', options);
    if (formatters.size >= KEPT_FORMATTERS) formatters.delete(formatters.keys().next().value!);
    formatters.set(key, kept);
  }
  return kept;
}

/** Ensure a timestamp string is parseable as UTC. Postgres timestamps without 'Z' get treated as local time by JS. */
function ensureUTC(iso: string): string {
  if (!iso) return iso;
  if (iso.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(iso)) return iso;
  return iso.trim() + 'Z';
}

/** Parse a date string safely — ensures bare Postgres timestamps are treated as UTC. */
function parseDate(iso: string): Date {
  return new Date(ensureUTC(iso));
}

function partsFor(date: Date) {
  const parts = formatter({
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZone: userTimezone,
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: value('year'), month: value('month'), day: value('day'),
    hour: value('hour'), minute: value('minute'),
  };
}

/** Calendar-day key for an instant in the signed-in user's timezone. */
export function dateKeyInUserTimezone(value: string | Date): string {
  const date = typeof value === 'string' ? parseDate(value) : value;
  const { year, month, day } = partsFor(date);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Clock position for an instant in the signed-in user's timezone. */
export function timePartsInUserTimezone(value: string | Date): { hour: number; minute: number } {
  const date = typeof value === 'string' ? parseDate(value) : value;
  const { hour, minute } = partsFor(date);
  return { hour, minute };
}

/** Convert a date/time entered as wall time in the signed-in user's timezone to a UTC instant. */
export function userWallTimeToIso(dateKey: string, time: string): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  if (![year, month, day, hour, minute].every(Number.isFinite)) {
    throw new Error('Invalid calendar date or time');
  }

  const desiredUtc = Date.UTC(year, month - 1, day, hour, minute);
  let instant = new Date(desiredUtc);
  // Resolve the zone offset at the target instant. A second pass handles DST boundaries.
  for (let i = 0; i < 2; i++) {
    const actual = partsFor(instant);
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute);
    instant = new Date(instant.getTime() + desiredUtc - actualUtc);
  }

  const actual = partsFor(instant);
  if (actual.year !== year || actual.month !== month || actual.day !== day || actual.hour !== hour || actual.minute !== minute) {
    throw new Error('This time does not exist in the selected timezone');
  }
  return instant.toISOString();
}

/**
 * As userWallTimeToIso, but for every time. One that is skipped, because the clocks jump, moves on by the size of the jump.
 * One that comes twice, because they go back, is the earlier.
 */
export function userWallTimeOrLaterToIso(dateKey: string, time: string): string {
  const wall = Date.parse(`${dateKey}T${time}Z`);
  if (!Number.isFinite(wall)) throw new Error('Invalid calendar date or time');
  const wallAt = (instant: number) => {
    const shown = wallTimePartsInUserTimezone(new Date(instant));
    return Date.parse(`${shown.date}T${shown.time}Z`);
  };
  // No zone is a day away from UTC, so these two offsets stand on either side of a change near this time.
  // The day after the end of the year 9999 cannot be read back: there only the offset before counts.
  const [before, after] = [-86_400_000, 86_400_000].map((away) => wall - (wallAt(wall + away) - (wall + away)));
  const instants = [before!, after!].filter((instant) => Number.isFinite(instant) && wallAt(instant) === wall);
  return new Date(instants.length ? Math.min(...instants) : before!).toISOString();
}

/** Date and time input values for an instant in the signed-in user's timezone. */
export function wallTimePartsInUserTimezone(value: string | Date): { date: string; time: string } {
  const instant = typeof value === 'string' ? parseDate(value) : value;
  const { year, month, day, hour, minute } = partsFor(instant);
  return {
    date: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

/** Long label for a date-only calendar key, without timezone rollover. */
export function formatCalendarDateLong(dateKey: string): string {
  const date = new Date(`${dateKey}T12:00:00Z`);
  return formatter({
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  }).format(date);
}

// "2:30 PM"
export function formatMessageTime(iso: string): string {
  return formatter({
    hour: 'numeric',
    minute: '2-digit',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// "Mar 28"
export function formatShortDate(iso: string): string {
  return formatter({
    month: 'short',
    day: 'numeric',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// "Mar 28, 2:30 PM"
export function formatDateTime(iso: string): string {
  return formatter({
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// "Mar 28, 2026"
export function formatFullDate(iso: string): string {
  return formatter({
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// "5m ago", "2h ago", "3d ago", "Mar 28"
export function formatRelative(iso: string): string {
  const now = Date.now();
  const diff = now - parseDate(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatShortDate(iso);
}

// "5m ago", "2h ago", "3d ago" (compact, no fallback to date — for dashboard)
export function formatRelativeCompact(iso: string): string {
  const diff = Date.now() - parseDate(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

// "Today" / "Yesterday" / "Friday, Mar 28"
export function formatDayLabel(iso: string): string {
  const date = parseDate(iso);
  const now = new Date();

  // Convert both to the user's timezone for day comparison
  const fmt = formatter({
    year: 'numeric', month: '2-digit', day: '2-digit',
    timeZone: userTimezone,
  });
  const dateStr = fmt.format(date);
  const nowStr = fmt.format(now);

  if (dateStr === nowStr) return 'Today';

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayStr = fmt.format(yesterday);
  if (dateStr === yesterdayStr) return 'Yesterday';

  return formatter({
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: userTimezone,
  }).format(date);
}

// "2:30 PM EDT" — with explicit timezone abbreviation
export function formatTimeWithZone(iso: string): string {
  return formatter({
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// For hover tooltip: "2:30 PM EDT · 12:00 AM IST (Rahul's time)"
export function formatTimeWithSenderZone(
  iso: string,
  senderTimezone?: string | null,
  senderName?: string,
): string {
  const viewerTime = formatTimeWithZone(iso);
  if (!senderTimezone || senderTimezone === userTimezone) return viewerTime;

  const senderTime = formatter({
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: senderTimezone,
  }).format(parseDate(iso));

  return `${viewerTime} · ${senderTime}${senderName ? ` (${senderName}'s time)` : ''}`;
}

// Check if two ISO dates are the same calendar day in the user's timezone
export function isSameDay(iso1: string, iso2: string): boolean {
  const fmt = formatter({
    year: 'numeric', month: '2-digit', day: '2-digit',
    timeZone: userTimezone,
  });
  return fmt.format(parseDate(iso1)) === fmt.format(parseDate(iso2));
}

// Format a Date object as "h:mm AM/PM" in user timezone (for calendar events etc.)
export function formatEventTime(iso: string): string {
  return formatter({
    hour: 'numeric',
    minute: '2-digit',
    timeZone: userTimezone,
  }).format(parseDate(iso));
}

// "Monday, March 28, 2026" — for dashboard header
export function formatFullDateLong(date: Date): string {
  return formatter({
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: userTimezone,
  }).format(date);
}

// "2:30 PM" — format current time for dashboard
export function formatCurrentTime(): string {
  return formatter({
    hour: 'numeric',
    minute: '2-digit',
    timeZone: userTimezone,
  }).format(new Date());
}
