/**
 * task-dates helper unit tests — timezone-aware "due today" / "overdue" /
 * "due within N days" predicates and day-boundary computation.
 *
 * Run: pnpm --filter @deft/api test -- task-dates
 *
 * These tests exercise pure JS only — no DB, no fixtures — so they run fast
 * and prove the tz math is correct across:
 *   1. A canonical case: task due at 23:00 UTC is "due today" for
 *      America/Los_Angeles (16:00 PDT local)
 *   2. Overdue detection across a tz boundary
 *   3. "Within N days" windows
 *   4. UTC day boundaries (sanity — should match simple UTC date math)
 *   5. Bad tz string falls back to UTC without throwing
 *   6. DST crossing — a 'now' just after a spring-forward still yields a
 *      correct 24-hour-ish boundary window
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calendarRange,
  isDueToday,
  isOverdue,
  isDueWithinDays,
  getDayBoundaries,
  isValidTimezone,
} from '../src/lib/task-dates.ts';

test('date-only calendar ranges use both local midnights, including clock changes and fractional offsets', () => {
  for (const [tz, day, start, end] of [
    ['America/Los_Angeles', '2027-03-14', '2027-03-14T08:00Z', '2027-03-15T07:00Z'],
    ['America/New_York', '2027-11-07', '2027-11-07T04:00Z', '2027-11-08T05:00Z'],
    ['Australia/Lord_Howe', '2027-10-03', '2027-10-02T13:30Z', '2027-10-03T13:00Z'],
    ['Asia/Kathmandu', '2027-01-01', '2026-12-31T18:15Z', '2027-01-01T18:15Z'],
    ['Pacific/Kiritimati', '2027-01-01', '2026-12-31T10:00Z', '2027-01-01T10:00Z'],
  ] as const) {
    assert.deepEqual(calendarRange(day, day, tz), { from: day, to: day, start: new Date(start), end: new Date(end) }, tz);
  }
});

test('mixed calendar endpoints compare viewer dates while two timestamps still compare instants', () => {
  const la = 'America/Los_Angeles';
  const day = '2027-03-14';
  const late = '2027-03-15T06:59:59Z';
  const early = '2027-03-14T07:59:59Z';
  assert.deepEqual(calendarRange(late, day, la), calendarRange(day, day, la));
  assert.deepEqual(calendarRange(day, late, la), calendarRange(day, day, la));
  assert.deepEqual(calendarRange(day, '2027-03-13T18:30Z', 'Asia/Kolkata'), calendarRange(day, day, 'Asia/Kolkata'));
  assert.deepEqual(calendarRange(early, early, la), calendarRange('2027-03-13', '2027-03-13', la));
  assert.equal(calendarRange(day, early, la), 'RANGE_TOO_LARGE');
  assert.equal(calendarRange(late, '2027-03-14T12:00Z', la), 'RANGE_TOO_LARGE');
});

test('calendar ranges reject impossible dates and enforce the 45-day limit across fall-back', () => {
  const tz = 'America/New_York';
  for (const bad of ['invalid', '2027-02-29', '2027-04-31', '2027-13-01', '2027-02-29T12:00Z', '0000-01-01']) {
    assert.equal(calendarRange(bad, bad, tz), 'INVALID_DATE');
  }
  assert.equal(typeof calendarRange('2027-11-01', '2027-12-16', tz), 'object');
  assert.equal(calendarRange('2027-11-01', '2027-12-17', tz), 'RANGE_TOO_LARGE');
  assert.equal(calendarRange('2027-11-01T04:00Z', '2027-12-16T05:00Z', tz), 'RANGE_TOO_LARGE');
});

test('isDueToday: task due at 23:00 UTC is due today in America/Los_Angeles (16:00 PDT)', () => {
  // 2025-07-15 is a PDT date (UTC-7). 23:00 UTC that day = 16:00 PDT same day.
  const now = new Date('2025-07-15T18:00:00.000Z'); // 11:00 PDT
  const due = new Date('2025-07-15T23:00:00.000Z'); // 16:00 PDT same day
  assert.equal(isDueToday(due, 'America/Los_Angeles', now), true);
});

test('isDueToday: a due date is the stored UTC date, the same day for everyone', () => {
  // Stored with a time (no writer does), 23:00 UTC on Jul 15 is still Jul 15 in
  // Kolkata, though that instant is already 04:30 on Jul 16 there.
  const due = new Date('2025-07-15T23:00:00.000Z');
  const jul15 = new Date('2025-07-15T10:00:00.000Z'); // 15:30 IST Jul 15
  const jul16 = new Date('2025-07-16T10:00:00.000Z'); // 15:30 IST Jul 16
  assert.equal(isDueToday(due, 'Asia/Kolkata', jul15), true);
  assert.equal(isDueToday(due, 'Asia/Kolkata', jul16), false);
  assert.equal(isOverdue(due, 'Asia/Kolkata', jul16), true);
});

test('isOverdue: a task due today, stored at midnight UTC, is not overdue west of UTC', () => {
  const due = new Date('2025-07-15T00:00:00.000Z'); // 17:00 PDT on Jul 14
  assert.equal(isOverdue(due, 'America/Los_Angeles', new Date('2025-07-15T18:00:00.000Z')), false);
  assert.equal(isDueToday(due, 'America/Los_Angeles', new Date('2025-07-15T18:00:00.000Z')), true);
  assert.equal(isOverdue(due, 'America/Los_Angeles', new Date('2025-07-16T06:59:59.000Z')), false);
  assert.equal(isOverdue(due, 'America/Los_Angeles', new Date('2025-07-16T07:00:00.000Z')), true);
});

test('isOverdue: task due at start of yesterday is overdue; due later today is not', () => {
  const now = new Date('2025-07-15T18:00:00.000Z'); // 11:00 PDT
  const yesterday = new Date('2025-07-14T20:00:00.000Z'); // 13:00 PDT Jul 14
  const laterToday = new Date('2025-07-15T23:00:00.000Z'); // 16:00 PDT Jul 15
  assert.equal(isOverdue(yesterday, 'America/Los_Angeles', now), true);
  assert.equal(isOverdue(laterToday, 'America/Los_Angeles', now), false);
});

test('isDueWithinDays: n=1 catches today and tomorrow but not day-after', () => {
  const now = new Date('2025-07-15T18:00:00.000Z'); // 11:00 PDT Jul 15
  const today = new Date('2025-07-15T23:00:00.000Z'); // 16:00 PDT Jul 15
  const tomorrow = new Date('2025-07-16T18:00:00.000Z'); // 11:00 PDT Jul 16
  const dayAfter = new Date('2025-07-17T18:00:00.000Z'); // 11:00 PDT Jul 17
  assert.equal(isDueWithinDays(today, 'America/Los_Angeles', 1, now), true);
  assert.equal(isDueWithinDays(tomorrow, 'America/Los_Angeles', 1, now), true);
  assert.equal(isDueWithinDays(dayAfter, 'America/Los_Angeles', 1, now), false);
});

test('null/undefined due dates are never due today, overdue, or within N days', () => {
  const now = new Date('2025-07-15T18:00:00.000Z');
  assert.equal(isDueToday(null, 'UTC', now), false);
  assert.equal(isOverdue(null, 'UTC', now), false);
  assert.equal(isDueWithinDays(null, 'UTC', 7, now), false);
  assert.equal(isDueToday(undefined, 'UTC', now), false);
});

test('getDayBoundaries: UTC day is exactly midnight-to-midnight', () => {
  const now = new Date('2025-07-15T18:00:00.000Z');
  const { start, end } = getDayBoundaries('UTC', 0, now);
  assert.equal(start.toISOString(), '2025-07-15T00:00:00.000Z');
  assert.equal(end.toISOString(), '2025-07-16T00:00:00.000Z');
});

test('getDayBoundaries: America/Los_Angeles day boundaries reflect PDT offset', () => {
  const now = new Date('2025-07-15T18:00:00.000Z'); // 11:00 PDT (UTC-7)
  const { start, end } = getDayBoundaries('America/Los_Angeles', 0, now);
  // Midnight PDT Jul 15 = 07:00 UTC; midnight PDT Jul 16 = 07:00 UTC Jul 16.
  assert.equal(start.toISOString(), '2025-07-15T07:00:00.000Z');
  assert.equal(end.toISOString(), '2025-07-16T07:00:00.000Z');
});

test('bad timezone string falls back to UTC without throwing', () => {
  const now = new Date('2025-07-15T18:00:00.000Z');
  const { start, end } = getDayBoundaries('Not/A_Real_Zone', 0, now);
  assert.equal(start.toISOString(), '2025-07-15T00:00:00.000Z');
  assert.equal(end.toISOString(), '2025-07-16T00:00:00.000Z');
  // And predicates still work — they just treat everything as UTC.
  assert.equal(isDueToday(new Date('2025-07-15T12:00:00.000Z'), 'Not/A_Real_Zone', now), true);
});

test('DST spring-forward: LA 2025-03-09 day window still spans ~midnight-to-midnight local', () => {
  // US DST started 2025-03-09. Midnight PST Mar 9 = 08:00 UTC; midnight PDT
  // Mar 10 = 07:00 UTC. The day is only 23 hours long locally.
  const now = new Date('2025-03-09T15:00:00.000Z'); // 08:00 PDT Mar 9
  const { start, end } = getDayBoundaries('America/Los_Angeles', 0, now);
  assert.equal(start.toISOString(), '2025-03-09T08:00:00.000Z');
  assert.equal(end.toISOString(), '2025-03-10T07:00:00.000Z');
  // A task due 20:00 UTC that day (13:00 PDT) is due today.
  assert.equal(isDueToday(new Date('2025-03-09T20:00:00.000Z'), 'America/Los_Angeles', now), true);
});

test('isValidTimezone accepts IANA zones and rejects empty or junk values', () => {
  assert.equal(isValidTimezone('Asia/Kolkata'), true);
  assert.equal(isValidTimezone('America/Los_Angeles'), true);
  assert.equal(isValidTimezone('UTC'), true);
  assert.equal(isValidTimezone('Not/A_Real_Zone'), false);
  assert.equal(isValidTimezone(''), false);
  assert.equal(isValidTimezone(null), false);
  assert.equal(isValidTimezone(undefined), false);
});

test('skipped local midnights start and end at the first instant of the new day', () => {
  // Africa/Cairo springs forward from 00:00 to 01:00 on 2026-04-24 (22:00Z) and 2027-04-30 (22:00Z);
  // Asia/Beirut springs forward from 00:00 to 01:00 on 2026-03-29 (22:00Z) and 2027-03-28 (22:00Z);
  // America/Santiago springs forward at 00:00 on 2026-09-06 (04:00Z); America/Havana on 2026-03-08 (05:00Z).
  for (const [tz, day, start, end] of [
    ['Africa/Cairo', '2026-04-23', '2026-04-22T22:00:00.000Z', '2026-04-23T22:00:00.000Z'],
    ['Africa/Cairo', '2026-04-24', '2026-04-23T22:00:00.000Z', '2026-04-24T21:00:00.000Z'],
    ['Africa/Cairo', '2027-04-29', '2027-04-28T22:00:00.000Z', '2027-04-29T22:00:00.000Z'],
    ['Asia/Beirut', '2026-03-28', '2026-03-27T22:00:00.000Z', '2026-03-28T22:00:00.000Z'],
    ['Asia/Beirut', '2026-03-29', '2026-03-28T22:00:00.000Z', '2026-03-29T21:00:00.000Z'],
    ['Asia/Beirut', '2027-03-27', '2027-03-26T22:00:00.000Z', '2027-03-27T22:00:00.000Z'],
    ['America/Santiago', '2026-09-05', '2026-09-05T04:00:00.000Z', '2026-09-06T04:00:00.000Z'],
    ['America/Havana', '2026-03-07', '2026-03-07T05:00:00.000Z', '2026-03-08T05:00:00.000Z'],
  ] as const) {
    assert.deepEqual(
      calendarRange(day, day, tz),
      { from: day, to: day, start: new Date(start), end: new Date(end) },
      `${tz} ${day}`,
    );
  }
});

test('all IANA zones in 2026-2027 match the first-instant reference on transitions and preserve all other days', () => {
  const fmtCache = new Map<string, Intl.DateTimeFormat>();
  const getFmt = (tz: string) => {
    let f = fmtCache.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      });
      fmtCache.set(tz, f);
    }
    return f;
  };
  const wallOf = (ms: number, tz: string) => {
    let y = 0, m = 0, d = 0, h = 0, min = 0;
    for (const p of getFmt(tz).formatToParts(new Date(ms))) {
      if (p.type === 'year') y = Number(p.value);
      else if (p.type === 'month') m = Number(p.value);
      else if (p.type === 'day') d = Number(p.value);
      else if (p.type === 'hour') h = Number(p.value);
      else if (p.type === 'minute') min = Number(p.value);
    }
    return { y, m, d, h, min, stamp: y * 10_000 + m * 100 + d };
  };
  // Slow, obviously right reference: earliest minute whose local date is >= (y, m, d).
  const firstInstantRef = (y: number, m: number, d: number, tz: string) => {
    const target = y * 10_000 + m * 100 + d;
    let lo = Date.UTC(y, m - 1, d) - 18 * 3_600_000;
    let hi = Date.UTC(y, m - 1, d) + 18 * 3_600_000;
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
      if (wallOf(mid, tz).stamp < target) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  // Previous 3-iteration fixed-point implementation, to verify non-skipped days are unchanged.
  const previousMidnight = (y: number, m: number, d: number, tz: string) => {
    const targetMs = Date.UTC(y, m - 1, d);
    let utcMs = targetMs;
    for (let i = 0; i < 3; i++) {
      const c = wallOf(utcMs, tz);
      const next = targetMs - (Date.UTC(c.y, c.m - 1, c.d, c.h, c.min) - utcMs);
      if (next === utcMs) return utcMs;
      utcMs = next;
    }
    return utcMs;
  };
  const offsetAt = (ms: number, tz: string) => {
    const c = wallOf(ms, tz);
    return Date.UTC(c.y, c.m - 1, c.d, c.h, c.min) - ms;
  };

  const fullYearSample = new Set([
    'Africa/Cairo', 'Asia/Beirut', 'America/Santiago', 'America/Havana',
    'America/Asuncion', 'America/Scoresbysund', 'Atlantic/Azores',
    'Australia/Lord_Howe', 'America/New_York', 'America/Los_Angeles',
    'Europe/London', 'Asia/Kolkata', 'Pacific/Kiritimati',
  ]);
  const zones = Intl.supportedValuesOf('timeZone');
  assert.ok(zones.length > 300);

  for (const tz of zones) {
    // Check every day of 2026-2027 for the full-year sample; for every other zone,
    // probe weekly to find every offset transition week and check every day around it plus year boundaries.
    const daysToCheck = new Set<number>([0, 364, 365, 729]);
    if (fullYearSample.has(tz)) {
      for (let d = 0; d < 730; d += 1) daysToCheck.add(d);
    } else {
      let prevOff = offsetAt(Date.UTC(2025, 11, 25), tz);
      for (let d = 0; d <= 735; d += 7) {
        const off = offsetAt(Date.UTC(2026, 0, 1 + d), tz);
        if (off !== prevOff) {
          for (let k = Math.max(0, d - 8); k <= Math.min(729, d + 2); k += 1) daysToCheck.add(k);
          prevOff = off;
        }
      }
    }

    for (const dayOff of daysToCheck) {
      const startDate = new Date(Date.UTC(2026, 0, 1 + dayOff));
      const nextDate = new Date(Date.UTC(2026, 0, 2 + dayOff));
      const y = startDate.getUTCFullYear();
      const m = startDate.getUTCMonth() + 1;
      const d = startDate.getUTCDate();
      const iso = startDate.toISOString().slice(0, 10);

      const range = calendarRange(iso, iso, tz);
      assert.equal(typeof range, 'object', `${tz} ${iso}`);
      const { start, end } = range as { start: Date; end: Date };

      const refStart = firstInstantRef(y, m, d, tz);
      const refEnd = firstInstantRef(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), tz);
      assert.equal(start.getTime(), refStart, `${tz} ${iso} start`);
      assert.equal(end.getTime(), refEnd, `${tz} ${iso} end`);

      const wcStart = wallOf(refStart, tz);
      const midnightExists = wcStart.h === 0 && wcStart.min === 0;
      if (midnightExists) {
        assert.equal(start.getTime(), previousMidnight(y, m, d, tz), `${tz} ${iso} non-skipped day must match previous result`);
      }
    }
  }
});

test('formatter cache clears once it reaches 500 accepted timezone spellings', () => {
  // Generate 505 distinct case spellings of Asia/Kolkata (11 letters -> 2048 valid spellings).
  const base = 'asia/kolkata';
  const spellings: string[] = [];
  for (let mask = 0; spellings.length < 505; mask += 1) {
    let bit = 0;
    let out = '';
    for (const ch of base) {
      if (ch === '/') {
        out += ch;
      } else {
        out += (mask & (1 << bit)) ? ch.toUpperCase() : ch;
        bit += 1;
      }
    }
    spellings.push(out);
  }

  const OriginalDtf = Intl.DateTimeFormat;
  let wallClockBuilds = 0;
  function SpyDtf(this: unknown, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    if (options?.hourCycle === 'h23') wallClockBuilds += 1;
    return new OriginalDtf(locales, options);
  }
  Object.setPrototypeOf(SpyDtf, OriginalDtf);
  SpyDtf.prototype = OriginalDtf.prototype;
  (Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = SpyDtf as unknown as typeof Intl.DateTimeFormat;
  try {
    for (const tz of spellings) {
      const r = calendarRange('2026-04-23', '2026-04-23', tz);
      assert.equal(typeof r, 'object');
    }
    // The 500-entry cap cleared the cache before adding the last spellings, so
    // the earliest spelling must rebuild while the newest spelling stays cached.
    wallClockBuilds = 0;
    calendarRange('2026-04-23', '2026-04-23', spellings[spellings.length - 1]!);
    assert.equal(wallClockBuilds, 0, 'newest spelling remains cached');

    wallClockBuilds = 0;
    calendarRange('2026-04-23', '2026-04-23', spellings[0]!);
    assert.equal(wallClockBuilds, 1, 'earliest spelling was evicted once cache reached 500 entries');
  } finally {
    (Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = OriginalDtf;
  }
});
