/** The dates of a repeating event (lib/event-repeat.ts). No database. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  eventRepeat, lastSeriesDate, movedDate, repeatSchema, repeatingIcsLines, seriesDateOn, seriesDates, zoneIcsLines, type EventRepeat,
} from '../src/lib/event-repeat.js';
import { generateICS } from '../src/lib/ics.js';

const FOREVER = new Date('9000-01-01T00:00:00Z');
const series = (start: string, repeat: Partial<EventRepeat>, minutes = 60, extra: Record<string, unknown> = {}) => {
  const timestamp = new Date(start);
  return {
    timestamp,
    metadata: {
      start: timestamp.toISOString(), end: new Date(timestamp.getTime() + minutes * 60_000).toISOString(), ...extra,
      repeat: { frequency: 'weekly', timezone: 'Europe/Berlin', until: null, count: null, skipped: [], ...repeat },
    },
  };
};
const starts = (event: ReturnType<typeof series>, from: string, to: string, limit?: number) =>
  seriesDates(event, new Date(from), new Date(to), limit).map((date) => date.start.toISOString().slice(0, 16));

test('daily, weekly and monthly dates lie on the day of the first date', () => {
  assert.deepEqual(starts(series('2026-03-02T09:00:00Z', { frequency: 'daily', timezone: 'UTC' }), '2026-03-04T00:00:00Z', '2026-03-06T00:00:00Z'),
    ['2026-03-04T09:00', '2026-03-05T09:00']);
  assert.deepEqual(starts(series('2026-03-02T09:00:00Z', { timezone: 'UTC' }), '2026-03-01T00:00:00Z', '2026-03-20T00:00:00Z'),
    ['2026-03-02T09:00', '2026-03-09T09:00', '2026-03-16T09:00']);
  assert.deepEqual(starts(series('2026-03-15T09:00:00Z', { frequency: 'monthly', timezone: 'UTC' }), '2026-12-01T00:00:00Z', '2027-02-01T00:00:00Z'),
    ['2026-12-15T09:00', '2027-01-15T09:00']);
});

test('the 31st falls on the last day of a shorter month and goes back to the 31st', () => {
  assert.deepEqual(starts(series('2027-12-31T09:00:00Z', { frequency: 'monthly', timezone: 'UTC' }), '2027-12-01T00:00:00Z', '2028-05-31T23:00:00Z'),
    ['2027-12-31T09:00', '2028-01-31T09:00', '2028-02-29T09:00', '2028-03-31T09:00', '2028-04-30T09:00', '2028-05-31T09:00']);
});

test('the clock time stays the same when clocks change, in the time zone of the series', () => {
  assert.deepEqual(starts(series('2026-03-22T08:00:00Z', {}), '2026-03-01T00:00:00Z', '2026-04-06T00:00:00Z'),
    ['2026-03-22T08:00', '2026-03-29T07:00', '2026-04-05T07:00']);
  // 02:30 does not exist on 29 March, and exists twice on 25 October.
  assert.deepEqual(starts(series('2026-03-28T01:30:00Z', { frequency: 'daily' }), '2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z'),
    ['2026-03-28T01:30', '2026-03-29T01:30', '2026-03-30T00:30']);
  assert.deepEqual(starts(series('2026-10-24T00:30:00Z', { frequency: 'daily' }), '2026-10-24T00:00:00Z', '2026-10-27T00:00:00Z'),
    ['2026-10-24T00:30', '2026-10-25T00:30', '2026-10-26T01:30']);
  const [across] = seriesDates(series('2026-03-27T22:00:00Z', { frequency: 'daily' }, 480), new Date('2026-03-28T12:00:00Z'), FOREVER, 1);
  assert.equal(across!.end!.getTime() - across!.start.getTime(), 480 * 60_000, 'it lasts as long as the first');
});

test('the day is the one in the time zone of the series, not in UTC', () => {
  const late = series('2026-01-31T04:00:00Z', { frequency: 'monthly', timezone: 'America/New_York' });
  assert.deepEqual(seriesDates(late, new Date('2026-01-01T00:00:00Z'), new Date('2026-04-01T04:30:00Z')).map((date) => date.date),
    ['2026-01-30', '2026-02-28', '2026-03-30']);
});

test('an end date is included, a number of times counts skipped dates, and neither gives more', () => {
  assert.deepEqual(starts(series('2026-03-02T09:00:00Z', { until: '2026-03-16' }), '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z').length, 3);
  const three = series('2026-03-02T09:00:00Z', { count: 3, skipped: ['2026-03-09'] });
  assert.deepEqual(starts(three, '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'), ['2026-03-02T09:00', '2026-03-16T09:00']);
  assert.equal(lastSeriesDate(three)?.date, '2026-03-16');
  assert.equal(lastSeriesDate(series('2026-03-02T09:00:00Z', { until: '2026-03-20', skipped: ['2026-03-16'] }))?.date, '2026-03-09');
  assert.equal(lastSeriesDate(series('2026-03-02T09:00:00Z', { count: 2, skipped: ['2026-03-02', '2026-03-09'] })), null);
  assert.equal(lastSeriesDate(series('2026-03-02T09:00:00Z', {})), null, 'a series without an end has no last date');
});

test('only the time asked for is worked out, however far away or long it is', () => {
  const began = performance.now();
  assert.equal(starts(series('1970-01-01T09:00:00Z', { frequency: 'daily' }), '2400-01-01T00:00:00Z', '2400-01-03T00:00:00Z').length, 2);
  assert.equal(starts(series('2026-01-01T09:00:00Z', { frequency: 'daily' }), '2026-01-01T00:00:00Z', '9000-01-01T00:00:00Z', 5).length, 5);
  assert.ok(starts(series('2026-01-01T09:00:00Z', { frequency: 'daily' }), '2026-01-01T00:00:00Z', '9000-01-01T00:00:00Z').length <= 1_000);
  assert.ok(performance.now() - began < 1_000);
});

test('an all-day series keeps its dates in every time zone', () => {
  const birthday = series('2026-03-28T00:00:00Z', { frequency: 'daily', timezone: 'America/New_York' }, 1440, { allDay: true });
  assert.deepEqual(starts(birthday, '2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z'), ['2026-03-28T00:00', '2026-03-29T00:00', '2026-03-30T00:00']);
});

test('one date by its day: a skipped day, a day between dates and nonsense are none', () => {
  const weekly = series('2026-03-02T09:00:00Z', { skipped: ['2026-03-09'] });
  assert.equal(seriesDateOn(weekly, '2026-03-16')?.start.toISOString(), '2026-03-16T09:00:00.000Z');
  for (const day of ['2026-03-09', '2026-03-10', '2026-02-23', '2026-02-30', 'x', '']) assert.equal(seriesDateOn(weekly, day), null, day);
});

test('when a series changes, a date goes to the date nearest to it, or stays only where the new series has it', () => {
  const monday = series('2026-03-02T09:00:00Z', {});
  assert.equal(movedDate(monday, series('2026-03-03T09:00:00Z', {}))('2026-03-09'), '2026-03-10');
  assert.equal(movedDate(monday, series('2026-03-09T10:00:00Z', {}))('2026-03-16'), '2026-03-16');
  assert.equal(movedDate(monday, series('2026-03-02T09:00:00Z', { frequency: 'daily' }))('2026-03-09'), '2026-03-09');
  assert.equal(movedDate(series('2026-03-02T09:00:00Z', { frequency: 'daily' }), monday)('2026-03-04'), null);
  assert.equal(movedDate(series('2026-01-31T09:00:00Z', { frequency: 'monthly' }), series('2026-02-01T09:00:00Z', { frequency: 'monthly' }))('2026-03-31'), '2026-04-01');
});

test('movedDate returns null outside the new series bounds and for malformed dates', () => {
  const dec = series('2026-12-07T09:00:00Z', { timezone: 'UTC' });
  const byCount = movedDate(dec, series('2026-12-08T09:00:00Z', { timezone: 'UTC', count: 2 }));
  assert.equal(byCount('2026-12-07'), '2026-12-08');
  assert.equal(byCount('2026-12-14'), '2026-12-15');
  assert.equal(byCount('2026-12-21'), null);
  const leftOut = movedDate(dec, series('2026-12-08T09:00:00Z', { timezone: 'UTC', count: 2 }), true);
  assert.equal(leftOut('2026-12-21'), '2026-12-22');
  assert.equal(leftOut('2026-11-30'), null);

  const byUntil = movedDate(dec, series('2026-12-08T09:00:00Z', { timezone: 'UTC', until: '2026-12-15' }));
  assert.equal(byUntil('2026-12-14'), '2026-12-15');
  assert.equal(byUntil('2026-12-21'), null);

  const laterStart = movedDate(series('2026-03-02T09:00:00Z', { timezone: 'UTC' }), series('2026-03-23T09:00:00Z', { timezone: 'UTC' }));
  assert.equal(laterStart('2026-03-09'), null);
  const shiftedPastMid = movedDate(series('2026-03-02T09:00:00Z', { timezone: 'UTC' }), series('2026-03-07T09:00:00Z', { timezone: 'UTC' }));
  assert.equal(shiftedPastMid('2026-03-02'), null);

  const monthlyShort = movedDate(
    series('2026-01-31T09:00:00Z', { frequency: 'monthly', timezone: 'UTC' }),
    series('2026-02-01T09:00:00Z', { frequency: 'monthly', timezone: 'UTC', count: 2 }),
  );
  assert.equal(monthlyShort('2026-03-31'), null);

  for (const bad of ['not-a-date', '', '2026-02-30', '2026-3-2']) {
    assert.equal(byCount(bad), null, bad);
  }
});

test('stored text that is not a repeat rule is not one, and what is sent is checked', () => {
  for (const repeat of [null, 'daily', {}, { frequency: 'yearly', timezone: 'UTC' }, { frequency: 'daily', timezone: 'Mars/Base' }]) {
    assert.equal(eventRepeat({ repeat }), null, JSON.stringify(repeat));
  }
  const ok = (value: unknown) => repeatSchema.safeParse(value).success;
  assert.ok(ok({ frequency: 'daily' }));
  assert.ok(ok({ frequency: 'monthly', count: 365, timezone: 'Europe/Berlin' }));
  assert.ok(ok({ frequency: 'weekly', until: '2026-12-31', count: null }));
  for (const bad of [{ frequency: 'yearly' }, { frequency: 'daily', count: 366 }, { frequency: 'daily', count: 0 }, { frequency: 'daily', until: '2026-02-30' },
    { frequency: 'daily', until: '2026-03-01', count: 2 }, { frequency: 'daily', timezone: 'Mars/Base' }, { frequency: 'daily', skipped: ['2026-03-01'] }]) {
    assert.ok(!ok(bad), JSON.stringify(bad));
  }
});

test('in a calendar file the series is one event with its rule, its time zone and its skipped dates', () => {
  const lines = (event: ReturnType<typeof series>) => repeatingIcsLines(event);
  assert.deepEqual(lines(series('2026-03-02T09:00:00Z', { skipped: ['2026-03-09'], until: '2026-06-01' })), [
    'DTSTART;TZID=Europe/Berlin:20260302T100000', 'DTEND;TZID=Europe/Berlin:20260302T110000',
    'RRULE:FREQ=WEEKLY;UNTIL=20260601T215959Z', 'EXDATE;TZID=Europe/Berlin:20260309T100000']);
  assert.deepEqual(lines(series('2026-01-31T09:00:00Z', { frequency: 'monthly', timezone: 'UTC', count: 5 })), [
    'DTSTART:20260131T090000Z', 'DTEND:20260131T100000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1;COUNT=5']);
  assert.deepEqual(lines(series('2026-03-28T00:00:00Z', { frequency: 'daily', skipped: ['2026-03-29'], until: '2026-04-02' }, 1440, { allDay: true })), [
    'DTSTART;VALUE=DATE:20260328', 'DTEND;VALUE=DATE:20260329', 'RRULE:FREQ=DAILY;UNTIL=20260402', 'EXDATE;VALUE=DATE:20260329']);
  const zone = zoneIcsLines('Europe/Berlin', new Date('2026-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'));
  assert.equal(zone.filter((line) => line === 'BEGIN:DAYLIGHT' || line === 'BEGIN:STANDARD').length, 3, 'as it was, and the two changes of the year');
  assert.ok(zone.join('\n').includes('BEGIN:DAYLIGHT\nDTSTART:20260329T020000\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0200'));
  assert.ok(zone.join('\n').includes('BEGIN:STANDARD\nDTSTART:20261025T030000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0100'));
});

test('a published calendar has each time zone once, however many series are in it', () => {
  const one = (uid: string, timezone: string) => ({ uid, summary: uid, start: new Date('2026-03-02T09:00:00Z'), repeating: series('2026-03-02T09:00:00Z', { timezone }) });
  const text = generateICS([one('a', 'Europe/Berlin'), one('b', 'Europe/Berlin'), one('c', 'Asia/Tokyo'), one('d', 'UTC')], { name: 'Team' });
  assert.deepEqual([...text.matchAll(/^TZID:(.*)\r$/gm)].map((match) => match[1]), ['Europe/Berlin', 'Asia/Tokyo']);
  assert.equal(text.match(/BEGIN:VEVENT/g)?.length, 4);
});
