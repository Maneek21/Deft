// ICS (RFC 5545) parse + generate for the calendar-sync feature.
//
// Parsing uses node-ical (battle-tested against real-world feeds from Google,
// Apple, Outlook). Generation is hand-rolled — the subset Deft emits is a
// minimal VCALENDAR with VEVENT children in UTC; an event that repeats in Deft
// is one VEVENT with its rule, in its own time zone (event-repeat.ts).
//
// What we expose:
//   - readICSFeed(text), parseICS(text) → normalised events, a repeating event
//     as one event per date (ics-series.ts)
//   - generateICS(...) → text/calendar string for the outbound feed
//   - newPublishToken() / hashPublishToken() helpers used by the routes layer

import { createHash, randomBytes } from 'node:crypto';
import nodeIcal from 'node-ical';
import { dateOnlyUtc, isCancelled, isSeries, keepExdateText, seriesDates, type FeedDate, type FeedEvent, type SeriesDate } from './ics-series.js';
import { icsZoneOf, repeatingIcsLines, zoneIcsLines } from './event-repeat.js';
import { PublicFetchError } from './public-http-fetch.js';
import { WorkspaceLimitError } from './workspace-limits.js';

export type ParsedEvent = {
  uid: string;
  summary: string;
  description: string | null;
  location: string | null;
  start: Date;
  end: Date | null;
  all_day: boolean;
  organizer: string | null;
  /** Which date of its series this is: the start it had in the series. Null for a single event. */
  occurrence: string | null;
  /** The date the event itself starts on: every single event, and one date of a series. */
  first: boolean;
};

export type ParsedFeed = {
  events: ParsedEvent[];
  /** The ids of the repeating events in the feed, with or without a date in the period read. */
  series: Set<string>;
  /** The ids of events that are in the feed but whose start cannot be read. */
  unread: Set<string>;
  /** The feed was read to its end, in time, so what it does not list is gone from the calendar. */
  complete: boolean;
  /** Some dates of repeating events were left out (limits, or a rule that cannot be read); the nearest are kept. */
  limited: boolean;
};

/** Which date of a series starts at `start`. */
export const occurrenceKey = (start: Date, allDay: boolean): string => allDay ? start.toISOString().slice(0, 10) : start.toISOString();

/**
 * Parse a raw ICS document into a flat array of events. Tolerates malformed
 * components (skips them) so a single bad VEVENT doesn't poison a whole feed.
 * A repeating event gives one event per date, from about a month before `now`
 * to about a year after it.
 */
export function parseICS(text: string, now = new Date()): ParsedEvent[] {
  return readICSFeed(text, now).events;
}

/** A calendar begins with its first line, after at most a byte order mark and blank lines. */
const beginsAsCalendar = (text: string): boolean => /^\uFEFF?\s*BEGIN:VCALENDAR[^\S\r\n]*(?:[\r\n]|$)/i.test(text);

/** Throws for a text that is not a calendar: a web page, or anything else that does not begin as one. */
export function assertCalendarText(text: string): void {
  if (beginsAsCalendar(text)) return;
  if (/<!doctype html|<html[\s>]/i.test(text.slice(0, 500))) throw new Error('The URL returned a web page, not an ICS feed');
  throw new Error('Not a calendar');
}

export function readICSFeed(text: string, now = new Date()): ParsedFeed {
  let raw: ReturnType<typeof nodeIcal.sync.parseICS>;
  try {
    // PostgreSQL text cannot hold NUL.
    raw = nodeIcal.sync.parseICS(keepExdateText(text.replaceAll('\0', '')));
  } catch (err) {
    throw new Error(`ICS parse failed: ${(err as Error).message}`);
  }

  const out: ParsedEvent[] = [];
  const series: Array<{ uid: string; event: FeedEvent }> = [];
  const seriesIds = new Set<string>();
  const unread = new Set<string>();
  for (const key of Object.keys(raw)) {
    const item = raw[key] as Record<string, unknown> | undefined;
    if (!item || item.type !== 'VEVENT') continue;

    const uid = shortUid(typeof item.uid === 'string' && item.uid ? item.uid : key);
    if (!validDate(item.start)) { // skip events with no parseable start
      unread.add(uid);
      continue;
    }
    const event = item as unknown as FeedEvent;

    if (event.recurrenceid !== undefined && !event.rrule && !event.rdate) {
      // Single dates of a series the feed does not include.
      seriesIds.add(uid);
      for (const date of new Set(Object.values(event.recurrences ?? {}))) {
        if (!validDate(date.start) || !validDate(date.recurrenceid) || isCancelled(date)) continue;
        const { start, allDay } = eventStart(date);
        const id = date.recurrenceid;
        out.push({
          ...eventFields(uid, date), start, end: eventEnd(date), all_day: allDay,
          occurrence: occurrenceKey(id.dateOnly ? new Date(dateOnlyUtc(id)) : id, id.dateOnly === true),
          first: date.recurrenceid.getTime() === event.recurrenceid.getTime(),
        });
      }
      continue;
    }
    if (isSeries(event)) {
      seriesIds.add(uid);
      if (!isCancelled(event)) series.push({ uid, event });
      continue;
    }

    const { start, allDay } = eventStart(event);
    out.push({ ...eventFields(uid, event), start, end: eventEnd(event), all_day: allDay, occurrence: null, first: true });
  }

  const { dates, limited, outOfTime } = seriesDates(series, now);
  for (const date of dates) out.push(seriesEvent(date));
  return { events: out, series: seriesIds, unread, complete: !outOfTime && isWholeFile(text), limited };
}

/** The file begins with its first line and ends with its last, so nothing is missing at either end. */
const isWholeFile = (text: string): boolean => beginsAsCalendar(text) && /[\r\n]END:VCALENDAR[\s\0]*$/i.test(text);

/** Every date of a series carries its id, and an index entry holds under 2,700 bytes: a longer id is kept as its hash. */
const shortUid = (uid: string): string => Buffer.byteLength(uid) > 2_000 ? createHash('sha256').update(uid).digest('hex') : uid;

/** A date that can be stored. */
function validDate(value: unknown): value is FeedDate {
  return value instanceof Date && value.getUTCFullYear() >= 1 && value.getUTCFullYear() <= 9999;
}

function eventStart(event: FeedEvent): { start: Date; allDay: boolean } {
  // node-ical exposes the all-day flag through a non-standard property
  // on the Date; fall back to "no end and exact midnight" heuristic.
  const { start } = event;
  if (start.dateOnly === true) return { start: new Date(dateOnlyUtc(start)), allDay: true };
  const allDay = !(event.end instanceof Date) && start.getUTCHours() === 0 && start.getUTCMinutes() === 0 && start.getUTCSeconds() === 0;
  return { start, allDay };
}

function eventEnd({ end }: FeedEvent): Date | null {
  if (!validDate(end)) return null;
  return end.dateOnly === true ? new Date(dateOnlyUtc(end)) : end;
}

/** Half of an emoji at the cut is replaced: PostgreSQL refuses it in JSON. */
const cut = (value: unknown, length: number): string | null => typeof value === 'string' ? value.slice(0, length).replace(/[\uD800-\uDBFF]$/, '\uFFFD') : null;

function eventFields(uid: string, event: FeedEvent) {
  return {
    uid,
    summary: cut(event.summary, 500) ?? '',
    description: cut(event.description, 5000),
    location: cut(event.location, 500),
    organizer: cut(extractOrganizer(event.organizer), 500),
  };
}

function seriesEvent(date: SeriesDate): ParsedEvent {
  const fields = eventFields(date.uid, date.event);
  return {
    ...fields,
    summary: fields.summary || eventFields(date.uid, date.base).summary,
    start: date.start, end: date.end, all_day: date.allDay,
    occurrence: occurrenceKey(date.original, date.base.start.dateOnly === true),
    first: date.first,
  };
}

export function extractICSCalendarName(text: string): string | null {
  const match = text.match(/^X-WR-CALNAME:(.+)$/im);
  if (!match?.[1]) return null;
  return match[1].replace(/\\,/g, ',').replace(/\\;/g, ';').trim().slice(0, 120) || null;
}

function extractOrganizer(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const v = value as { val?: string; params?: { CN?: string } };
    return v.params?.CN ?? v.val ?? null;
  }
  return null;
}

// ─── Outbound generation ──────────────────────────────────────────────────────

export type OutboundEvent = {
  uid: string;
  summary: string;
  description?: string | null;
  location?: string | null;
  start: Date;
  end?: Date | null;
  all_day?: boolean;
  url?: string | null;
  /** An event that repeats: its row, instead of start, end and all_day. */
  repeating?: { timestamp: Date; metadata: unknown };
};

/**
 * Generate an RFC 5545 VCALENDAR document. An event that repeats has its time
 * zone, so that its clock time stays the same; anything else is in UTC
 * — Apple/Google/Outlook all accept this. Unfolds long lines correctly so
 * subscribers don't reject the feed.
 */
export function generateICS(events: OutboundEvent[], opts: { name: string; description?: string }): string {
  const stamp = formatUTC(new Date());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Deft//Deft Calendar Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(opts.name)}`,
  ];
  if (opts.description) lines.push(`X-WR-CALDESC:${escapeText(opts.description)}`);

  const zones = new Set(events.flatMap(({ repeating }) => (repeating && icsZoneOf(repeating)) || []));
  for (const zone of zones) lines.push(...zoneLines(zone, stamp.slice(0, 8)));

  for (const e of events) {
    if (!e.start || !(e.start instanceof Date)) continue;
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeText(e.uid)}`);
    lines.push(`DTSTAMP:${stamp}`);
    if (e.repeating) {
      lines.push(...repeatingIcsLines(e.repeating));
    } else if (e.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${formatDate(e.start)}`);
      // DTEND is the day after the last one: an end during a day takes in that day, and no end is at or before the start.
      const end = e.end && new Date(Math.ceil(e.end.getTime() / 86_400_000) * 86_400_000);
      if (end && end > e.start) lines.push(`DTEND;VALUE=DATE:${formatDate(end)}`);
    } else {
      lines.push(`DTSTART:${formatUTC(e.start)}`);
      if (e.end) lines.push(`DTEND:${formatUTC(e.end)}`);
    }
    lines.push(`SUMMARY:${escapeText(e.summary)}`);
    if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
    if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
    if (e.url) lines.push(`URL:${escapeText(e.url)}`);
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  // RFC 5545 §3.1: lines longer than 75 octets MUST be folded with CRLF + space.
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

const YEAR = 366 * 86_400_000;
const zonesOfDay: { day: string; lines: Map<string, string[]> } = { day: '', lines: new Map() };
/** A zone's clock changes from five years ago to two years ahead, worked out once a day for all calendars. */
function zoneLines(zone: string, day: string): string[] {
  if (zonesOfDay.day !== day) Object.assign(zonesOfDay, { day, lines: new Map() });
  let lines = zonesOfDay.lines.get(zone);
  if (!lines) {
    const now = Date.now();
    lines = zoneIcsLines(zone, new Date(now - 5 * YEAR), new Date(now + 2 * YEAR), new Date(0));
    zonesOfDay.lines.set(zone, lines);
  }
  return lines;
}

function formatUTC(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    d.getUTCFullYear().toString() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    'T' +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z'
  );
}

function formatDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return d.getUTCFullYear().toString() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
}

function escapeText(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

/** Folds at 75 bytes of UTF-8, the space before a continued line included, and never inside a character. */
function foldLine(line: string): string {
  if (Buffer.byteLength(line) <= 75) return line;
  let folded = '';
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 75) {
      folded += '\r\n ';
      bytes = 1;
    }
    folded += character;
    bytes += size;
  }
  return folded;
}

// ─── Outbound publish-token helpers ──────────────────────────────────────────

/**
 * Generate a fresh URL-safe token. 32 bytes of entropy = 256 bits, encoded
 * base64url (43 chars). Plenty of unguessability for a public feed URL.
 */
export function newPublishToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Neutral, fixed message for a failed feed fetch or import (shown, stored and logged). */
export function humanizeIcsError(err: unknown): string {
  if (err instanceof WorkspaceLimitError) return 'This workspace reached its limit of outside requests; the feed syncs again on its next turn.';
  if (err instanceof PublicFetchError) {
    if (err.kind === 'too_large') return 'Feed is too large to import.';
    if (err.kind === 'timeout') return 'Feed request timed out.';
    if (err.kind === 'unreachable') return 'Could not reach the feed URL.';
    if (err.kind === 'bad_encoding') return 'Feed response could not be decoded.';
    if (err.status === 401 || err.status === 403) return 'Feed requires login or is not public/secret-shareable.';
    if (err.status === 404) return 'Feed URL was not found.';
    return `Feed server returned HTTP ${err.status}.`;
  }
  const message = (err as Error)?.message ?? '';
  if (/web page/i.test(message)) return 'The URL returned a web page, not a calendar feed. Use the secret/public ICS URL.';
  if (message === 'Not a calendar') return 'This address does not lead to a calendar. Use the secret/public ICS URL.';
  if (/^ICS parse failed/.test(message)) return 'Feed could not be read as a calendar.';
  return 'Feed could not be imported.';
}
