/**
 * A repeating event of a calendar feed gives one event per date, from about a
 * month before now to about a year after it. No database.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/ics-repeating-events.test.ts
 */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { parseICS, readICSFeed } from '../src/lib/ics.js';

const NOW = new Date('2026-03-02T12:00:00Z');
const event = (...lines: string[]) => ['BEGIN:VEVENT', 'UID:series', 'SUMMARY:Standup', ...lines, 'END:VEVENT'];
const feed = (...events: string[][]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
const read = (...events: string[][]) => parseICS(feed(...events), NOW).sort((a, b) => a.start.getTime() - b.start.getTime());
const starts = (...events: string[][]) => read(...events).map((date) => date.start.toISOString().replace(':00.000Z', 'Z'));
const days = (...events: string[][]) => read(...events).map((date) => date.start.toISOString().slice(0, 10));
const NY = 'DTSTART;TZID=America/New_York:';

test('daily, weekly on several days, monthly and yearly rules', () => {
  assert.deepEqual(starts(event('DTSTART:20260301T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3')),
    ['2026-03-01T09:00Z', '2026-03-03T09:00Z', '2026-03-05T09:00Z']);
  assert.deepEqual(days(event('DTSTART:20260302T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260309T090000Z')),
    ['2026-03-02', '2026-03-04', '2026-03-06', '2026-03-09']);
  assert.deepEqual(days(event('DTSTART:20260310T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=3')), ['2026-03-10', '2026-04-14', '2026-05-12']);
  assert.deepEqual(days(event('DTSTART:20260331T090000Z', 'RRULE:FREQ=MONTHLY;COUNT=3')), ['2026-03-31', '2026-05-31', '2026-07-31']);
  assert.deepEqual(days(event('DTSTART;VALUE=DATE:19900301', 'RRULE:FREQ=YEARLY')), ['2026-03-01', '2027-03-01']);
});

test('an endless series that began years ago gives the period around now, and moves on with it', () => {
  const series = event(NY + '20160104T090000', 'DTEND;TZID=America/New_York:20160104T093000', 'RRULE:FREQ=WEEKLY');
  const dates = read(series);
  assert.equal(dates[0]?.start.toISOString(), '2026-02-02T14:00:00.000Z');
  assert.equal(dates.at(-1)?.start.toISOString(), '2027-03-01T14:00:00.000Z');
  assert.equal(dates.length, 57);
  assert.ok(dates.every((date) => date.end!.getTime() - date.start.getTime() === 30 * 60_000 && date.summary === 'Standup' && date.uid === 'series'));
  assert.equal(new Set(dates.map((date) => date.occurrence)).size, 57);
  const later = parseICS(feed(series), new Date('2026-03-16T12:00:00Z'));
  assert.equal(later.filter((date) => !dates.some((before) => before.occurrence === date.occurrence)).length, 2);
});

test('a series that ended, or has not begun within a year, has no date', () => {
  assert.deepEqual(starts(event('DTSTART:20200106T090000Z', 'RRULE:FREQ=WEEKLY;COUNT=10')), []);
  assert.deepEqual(starts(event('DTSTART:20290106T090000Z', 'RRULE:FREQ=WEEKLY')), []);
});

test('09:00 stays 09:00 in the event\'s time zone across a clock change', () => {
  assert.deepEqual(starts(event(NY + '20260301T090000', 'RRULE:FREQ=WEEKLY;COUNT=3')),
    ['2026-03-01T14:00Z', '2026-03-08T13:00Z', '2026-03-15T13:00Z']);
  assert.deepEqual(starts(event('DTSTART;TZID=Pacific Standard Time:20260306T200000', 'RRULE:FREQ=DAILY;COUNT=4',
    'EXDATE;TZID=Pacific Standard Time:20260308T200000')), ['2026-03-07T04:00Z', '2026-03-08T04:00Z', '2026-03-10T03:00Z']);
});

test('UNTIL includes its last date', () => {
  assert.deepEqual(days(event(NY + '20260302T090000', 'RRULE:FREQ=DAILY;UNTIL=20260304T140000Z')), ['2026-03-02', '2026-03-03', '2026-03-04']);
  assert.deepEqual(days(event(NY + '20260302T090000', 'RRULE:FREQ=DAILY;UNTIL=20260304')), ['2026-03-02', '2026-03-03', '2026-03-04']);
  assert.deepEqual(days(event('DTSTART;VALUE=DATE:20260302', 'RRULE:FREQ=DAILY;UNTIL=20260304')), ['2026-03-02', '2026-03-03', '2026-03-04']);
});

test('EXDATE removes dates, written in the event\'s zone, in UTC or as a day', () => {
  const daily = [NY + '20260302T200000', 'RRULE:FREQ=DAILY;COUNT=5'];
  assert.deepEqual(starts(event(...daily, 'EXDATE;TZID=America/New_York:20260302T200000,20260303T200000', 'EXDATE:20260305T010000Z', 'EXDATE;VALUE=DATE:20260305')),
    ['2026-03-07T01:00Z']);
  assert.deepEqual(days(event('DTSTART;VALUE=DATE:20260302', 'RRULE:FREQ=DAILY;COUNT=4', 'EXDATE;VALUE=DATE:20260303', 'EXDATE:20260304T000000Z')),
    ['2026-03-02', '2026-03-05']);
});

test('RDATE adds dates, with or without a rule', () => {
  assert.deepEqual(starts(event(NY + '20260302T090000', 'RDATE;TZID=America/New_York:20260304T090000,20260310T100000', 'RDATE:20260305T140000Z')),
    ['2026-03-02T14:00Z', '2026-03-04T14:00Z', '2026-03-05T14:00Z', '2026-03-10T14:00Z']);
  assert.deepEqual(days(event('DTSTART;VALUE=DATE:20260302', 'RRULE:FREQ=WEEKLY;COUNT=2', 'RDATE;VALUE=DATE:20260309,20260311')),
    ['2026-03-02', '2026-03-09', '2026-03-11']);
  assert.deepEqual(starts(event('DTSTART:20260302T090000Z', 'RDATE;VALUE=PERIOD:20260304T100000Z/PT1H')), ['2026-03-02T09:00Z', '2026-03-04T10:00Z']);
});

test('a date moved, changed or cancelled on its own', () => {
  const daily = event(NY + '20260302T090000', 'DTEND;TZID=America/New_York:20260302T100000', 'RRULE:FREQ=DAILY;COUNT=4');
  const single = (id: string, ...lines: string[]) => ['BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID;TZID=America/New_York:${id}`, ...lines, 'END:VEVENT'];
  const changes = [
    single('20260303T090000', NY + '20260320T150000', 'SUMMARY:Moved'),
    single('20260304T090000', NY + '20260304T090000', 'STATUS:CANCELLED'),
    single('20260305T090000', NY + '20260305T090000', 'SUMMARY:Renamed', 'LOCATION:Room 2'),
  ];
  for (const dates of [read(daily, ...changes), read(...changes, daily)]) {
    assert.deepEqual(dates.map((date) => [date.summary, date.start.toISOString(), date.occurrence]), [
      ['Standup', '2026-03-02T14:00:00.000Z', '2026-03-02T14:00:00.000Z'],
      ['Renamed', '2026-03-05T14:00:00.000Z', '2026-03-05T14:00:00.000Z'],
      ['Moved', '2026-03-20T19:00:00.000Z', '2026-03-03T14:00:00.000Z'],
    ]);
    assert.equal(dates[1]?.location, 'Room 2');
  }
  const day = (id: string, ...lines: string[]) => ['BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID;VALUE=DATE:${id}`, ...lines, 'END:VEVENT'];
  assert.deepEqual(days(event('DTSTART;VALUE=DATE:20260302', 'RRULE:FREQ=DAILY;COUNT=3'), day('20260303', 'DTSTART;VALUE=DATE:20260401')),
    ['2026-03-02', '2026-03-04', '2026-04-01']);
  assert.deepEqual(starts(event(NY + '20260302T200000', 'RRULE:FREQ=DAILY;COUNT=2'), day('20260303', NY + '20260303T210000')),
    ['2026-03-03T01:00Z', '2026-03-04T02:00Z']);
  // A date moved out of the period is not shown; one moved into it is.
  const weekly = event('DTSTART:20250106T090000Z', 'RRULE:FREQ=WEEKLY');
  const moved = (from: string, to: string) => ['BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID:${from}`, `DTSTART:${to}`, 'END:VEVENT'];
  assert.ok(!starts(weekly, moved('20260309T090000Z', '20280101T090000Z')).some((start) => /^2026-03-09|^2028/.test(start)));
  assert.ok(starts(weekly, moved('20250113T090000Z', '20260311T090000Z')).includes('2026-03-11T09:00Z'));
});

test('single dates of a series the feed leaves out are each kept', () => {
  const single = (id: string) => ['BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID:${id}`, `DTSTART:${id}`, 'SUMMARY:Guest', 'END:VEVENT'];
  assert.deepEqual(starts(single('20260303T090000Z'), single('20260310T090000Z')), ['2026-03-03T09:00Z', '2026-03-10T09:00Z']);
});

test('all-day dates are midnight UTC and keep their length, single or repeating', () => {
  const dates = read(event('DTSTART;VALUE=DATE:20260306', 'DTEND;VALUE=DATE:20260308', 'RRULE:FREQ=WEEKLY;COUNT=2'));
  assert.deepEqual(dates.map((date) => [date.start.toISOString(), date.end?.toISOString(), date.all_day, date.occurrence]), [
    ['2026-03-06T00:00:00.000Z', '2026-03-08T00:00:00.000Z', true, '2026-03-06'],
    ['2026-03-13T00:00:00.000Z', '2026-03-15T00:00:00.000Z', true, '2026-03-13'],
  ]);
  const [single] = read(event('DTSTART;VALUE=DATE:20260306'));
  assert.deepEqual([single?.start.toISOString(), single?.end?.toISOString(), single?.all_day, single?.occurrence],
    ['2026-03-06T00:00:00.000Z', '2026-03-07T00:00:00.000Z', true, null]);
});

test('a cancelled series has no dates, and a single event is read as before', () => {
  const cancelled = readICSFeed(feed(event('DTSTART:20260302T090000Z', 'RRULE:FREQ=DAILY', 'STATUS:CANCELLED')), NOW);
  assert.deepEqual([cancelled.events, [...cancelled.series]], [[], ['series']]);
  const old = readICSFeed(feed(event('DTSTART:20200302T090000Z')), NOW);
  assert.deepEqual([old.events.length, old.events[0]?.occurrence, old.series.size, old.limited], [1, null, 0, false]);
});

const many = (count: number, ...lines: string[]) => feed(...Array.from({ length: count }, (_, i) =>
  ['BEGIN:VEVENT', `UID:s${i}`, ...lines, 'END:VEVENT']));
const farthest = (dates: Array<{ start: Date }>) => Math.max(...dates.map((date) => Math.abs(date.start.getTime() - NOW.getTime()))) / 86_400_000;

test('limits: a dense rule keeps the nearest dates and says so', () => {
  for (const rule of ['FREQ=SECONDLY', 'FREQ=MINUTELY', 'FREQ=HOURLY;BYMINUTE=0,15,30,45']) {
    const { events, limited } = readICSFeed(feed(event('DTSTART:20160104T090000Z', `RRULE:${rule}`)), NOW);
    assert.equal(limited, true, rule);
    assert.ok(events.length > 1_000 && events.length <= 5_000, `${rule}: ${events.length}`);
    assert.ok(farthest(events) < 40, rule);
  }
  assert.equal(readICSFeed(feed(event('DTSTART:20160104T090000Z', 'RRULE:FREQ=DAILY;BYHOUR=9,17')), NOW).limited, false);
});

test('limits: a feed with very many series keeps the nearest 20,000 dates, in bounded time', () => {
  for (const [count, rule] of [[5_000, 'FREQ=DAILY'], [2_000, 'FREQ=DAILY'], [5_000, 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'], [2_000, 'FREQ=SECONDLY']] as const) {
    const began = Date.now();
    // With the clock held still a slow machine reads the 2,000 to the end as well.
    const still = count === 2_000 ? mock.method(performance, 'now', () => 0) : null;
    const { events, limited, complete } = readICSFeed(many(count, NY + '20160104T090000', `RRULE:${rule}`), NOW);
    still?.mock.restore();
    assert.ok(Date.now() - began < 25_000, `${count} ${rule}`);
    assert.ok(events.length <= 20_000);
    assert.equal(limited, true, `${count} ${rule}`);
    assert.ok(complete || count !== 2_000);
    if (rule === 'FREQ=DAILY' && complete) {
      assert.equal(events.length, 20_000);
      assert.ok(farthest(events) <= Math.ceil(10_000 / count) + 1);
    }
  }
});

test('limits: many rules with several dates a day are read in bounded time, and do not shorten the others', () => {
  const rules = (count: number, rule: string) => Array.from({ length: count }, (_, i) => event(`UID:r${rule.length}-${i}`, 'DTSTART:20260201T090000Z', `RRULE:${rule}`).filter((line) => line !== 'UID:series'));
  const every = rules(500, 'FREQ=SECONDLY');
  const began = Date.now();
  assert.equal(readICSFeed(feed(...every), NOW).limited, true);
  assert.ok(Date.now() - began < 10_000, `${Date.now() - began} ms`);
  const still = mock.method(performance, 'now', () => 0);
  const dense = readICSFeed(feed(...every), NOW);
  const mixed = readICSFeed(feed(...rules(5, 'FREQ=DAILY;BYHOUR=9,17'), ...rules(200, 'FREQ=WEEKLY')), NOW);
  still.mock.restore();
  assert.deepEqual([dense.events.length, dense.limited], [20_000, true]);
  assert.equal(mixed.limited, false, 'twice a day, for the whole period');
});

test('limits: when the time is up, what was read so far stays and the feed counts as not read to its end', () => {
  const series = Array.from({ length: 600 }, (_, i) => event(`UID:t${i}`, 'DTSTART:20260201T090000Z', 'RRULE:FREQ=DAILY').filter((line) => line !== 'UID:series'));
  for (const [name, count, step, dates] of [
    // Each look at the clock is one step; the limit is 3,000 ms.
    ['while the series are prepared', 100, 100, 0],
    ['in the only pass over them', 40, 40, 398 * 34],
    ['in the first pass of many', 100, 20, 2 * 49],
    ['in the second pass of many', 600, 2, 600 * 2],
    ['in the last pass of many', 300, 2.2, 300 * 61],
  ] as const) {
    let clock = 0;
    const watch = mock.method(performance, 'now', () => (clock += step));
    const read = readICSFeed(feed(...series.slice(0, count)), NOW);
    watch.mock.restore();
    assert.deepEqual([read.complete, read.limited], [false, true], name);
    assert.ok(Math.abs(read.events.length - dates) <= dates / 20, `${name}: ${read.events.length}`);
  }
  const whole = readICSFeed(feed(...series.slice(0, 40)), NOW);
  assert.deepEqual([whole.complete, whole.limited], [true, false]);
});

test('limits: many rules with several dates a day that begin after the days they are read for count as cut short', () => {
  const twiceADay = (start: string) => readICSFeed(many(100, `DTSTART:${start}T090000Z`, 'RRULE:FREQ=DAILY;BYHOUR=9,17;COUNT=20'), NOW);
  for (const [start, dates, limited] of [['20260730', 0, true], ['20260315', 2_000, true], ['20250301', 0, false]] as const) {
    const still = mock.method(performance, 'now', () => 0);
    const read = twiceADay(start);
    still.mock.restore();
    assert.deepEqual([read.events.length, read.limited], [dates, limited], start);
  }
});

test('limits: many series that fit are read in full', () => {
  const { events, limited } = readICSFeed(many(800, 'DTSTART:20160104T090000Z', 'RRULE:FREQ=MONTHLY'), NOW);
  assert.equal(limited, false);
  assert.equal(events.length, 800 * parseICS(many(1, 'DTSTART:20160104T090000Z', 'RRULE:FREQ=MONTHLY'), NOW).length);
});

test('limits: very long lists of added and removed dates', () => {
  const stamp = (i: number) => new Date(Date.UTC(2026, 2, 3) + i * 60_000).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const list = Array.from({ length: 100_000 }, (_, i) => stamp(i)).join(',');
  const { events, limited } = readICSFeed(feed(event('DTSTART:20260302T090000Z', `RDATE:${list}`)), NOW);
  assert.deepEqual([events.length, limited], [20_000, true]);
  assert.equal(parseICS(feed(event('DTSTART:20260302T090000Z', `RDATE:${list}`, `EXDATE:${list}`)), NOW).length, 1);
});

test('a feed is read to its end only with its first line and its last', () => {
  const whole = feed(event('DTSTART:20260302T090000Z'));
  for (const text of [whole, `\uFEFF${whole}\r\n\r\n`, whole.replaceAll('\r\n', '\n'), whole + whole]) assert.equal(readICSFeed(text, NOW).complete, true, JSON.stringify(text));
  const lines = whole.trim().split('\r\n');
  for (const text of [lines.slice(1).join('\r\n'), lines.slice(0, -1).join('\r\n'), `${whole}BEGIN:VCALENDAR\r\nVERSION:2.0\r\n`, `<p>Sorry</p>\r\n${whole}`, `${whole}<p>Too many requests</p>`]) {
    assert.equal(readICSFeed(text, NOW).complete, false, JSON.stringify(text));
  }
});
