import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateKeyInUserTimezone,
  formatCalendarDateLong,
  formatDayLabel,
  formatEventTime,
  formatTimeWithSenderZone,
  isSameDay,
  setUserTimezone,
  timePartsInUserTimezone,
  userWallTimeOrLaterToIso,
  userWallTimeToIso,
  wallTimePartsInUserTimezone,
} from './time';

test('calendar instants use the selected profile timezone consistently', () => {
  setUserTimezone('America/Los_Angeles');
  const instant = '2026-07-18T05:45:00.000Z';

  assert.equal(dateKeyInUserTimezone(instant), '2026-07-17');
  assert.equal(formatEventTime(instant), '10:45 PM');
  assert.deepEqual(timePartsInUserTimezone(instant), { hour: 22, minute: 45 });
  assert.equal(formatCalendarDateLong('2026-07-17'), 'Friday, July 17, 2026');
});

test('date-only calendar labels never roll into an adjacent timezone day', () => {
  setUserTimezone('Asia/Calcutta');
  assert.equal(formatCalendarDateLong('2026-07-18'), 'Saturday, July 18, 2026');
});

test('calendar wall time is persisted as an instant in the selected profile timezone', () => {
  setUserTimezone('Asia/Calcutta');
  const instant = userWallTimeToIso('2026-09-09', '09:00');

  assert.equal(instant, '2026-09-09T03:30:00.000Z');
  assert.deepEqual(wallTimePartsInUserTimezone(instant), {
    date: '2026-09-09',
    time: '09:00',
  });
});

test('calendar wall time conversion observes daylight-saving offsets', () => {
  setUserTimezone('America/Los_Angeles');
  assert.equal(userWallTimeToIso('2026-07-18', '09:00'), '2026-07-18T16:00:00.000Z');
});

test('calendar wall time handles UTC and rejects the daylight-saving gap', () => {
  setUserTimezone('UTC');
  assert.equal(userWallTimeToIso('2026-09-09', '09:00'), '2026-09-09T09:00:00.000Z');
  setUserTimezone('America/Los_Angeles');
  assert.throws(() => userWallTimeToIso('2026-03-08', '02:30'), /does not exist/);
  const repeated = userWallTimeToIso('2026-11-01', '01:30');
  assert.deepEqual(wallTimePartsInUserTimezone(repeated), { date: '2026-11-01', time: '01:30' });
});

test('a wall time that is skipped moves on by the jump, and one that comes twice is the earlier', () => {
  for (const [zone, day, time, instant, shownDay, shownTime] of [
    ['Europe/Berlin', '2026-03-29', '02:30', '2026-03-29T01:30:00.000Z', '2026-03-29', '03:30'],
    ['Europe/Berlin', '2026-03-29', '01:59', '2026-03-29T00:59:00.000Z', '2026-03-29', '01:59'],
    ['Europe/Berlin', '2026-03-29', '03:00', '2026-03-29T01:00:00.000Z', '2026-03-29', '03:00'],
    ['Europe/Berlin', '2026-10-25', '02:30', '2026-10-25T00:30:00.000Z', '2026-10-25', '02:30'],
    ['Europe/Berlin', '2026-10-25', '03:00', '2026-10-25T02:00:00.000Z', '2026-10-25', '03:00'],
    ['Europe/Berlin', '2026-07-18', '09:00', '2026-07-18T07:00:00.000Z', '2026-07-18', '09:00'],
    ['America/New_York', '2026-03-08', '02:30', '2026-03-08T07:30:00.000Z', '2026-03-08', '03:30'],
    ['America/New_York', '2026-11-01', '01:30', '2026-11-01T05:30:00.000Z', '2026-11-01', '01:30'],
    ['America/New_York', '2026-07-18', '09:00', '2026-07-18T13:00:00.000Z', '2026-07-18', '09:00'],
    ['Australia/Lord_Howe', '2026-10-04', '02:15', '2026-10-03T15:45:00.000Z', '2026-10-04', '02:45'],
    ['Australia/Lord_Howe', '2026-04-05', '01:45', '2026-04-04T14:45:00.000Z', '2026-04-05', '01:45'],
    ['Australia/Lord_Howe', '2026-07-18', '09:00', '2026-07-17T22:30:00.000Z', '2026-07-18', '09:00'],
    ['America/Scoresbysund', '2026-03-28', '23:30', '2026-03-29T01:30:00.000Z', '2026-03-29', '00:30'],
    ['America/Scoresbysund', '2026-10-24', '23:30', '2026-10-25T00:30:00.000Z', '2026-10-24', '23:30'],
    ['America/Scoresbysund', '2026-07-18', '09:00', '2026-07-18T10:00:00.000Z', '2026-07-18', '09:00'],
  ] as const) {
    setUserTimezone(zone);
    const at = `${zone} ${day} ${time}`;
    assert.equal(userWallTimeOrLaterToIso(day, time), instant, at);
    assert.deepEqual(wallTimePartsInUserTimezone(instant), { date: shownDay, time: shownTime }, at);
  }
  assert.throws(() => userWallTimeOrLaterToIso('', '09:00'), /Invalid/);
});

test('a year below 1000 keeps its four digits', () => {
  setUserTimezone('UTC');
  assert.deepEqual(wallTimePartsInUserTimezone('0026-07-18T09:00:00.000Z'), { date: '0026-07-18', time: '09:00' });
  assert.deepEqual(wallTimePartsInUserTimezone('0999-07-18T09:00:00.000Z'), { date: '0999-07-18', time: '09:00' });
  assert.equal(userWallTimeOrLaterToIso('0026-07-18', '09:00'), '0026-07-18T09:00:00.000Z');
});

test('the last days of the year 9999 have a time too', () => {
  for (const [zone, day, time, instant] of [
    ['UTC', '9999-12-31', '23:59', '9999-12-31T23:59:00.000Z'],
    ['Asia/Kolkata', '9999-12-31', '09:00', '9999-12-31T03:30:00.000Z'],
    ['Asia/Tokyo', '9999-12-31', '00:00', '9999-12-30T15:00:00.000Z'],
    ['America/New_York', '9999-12-30', '09:00', '9999-12-30T14:00:00.000Z'],
    ['America/New_York', '9999-12-31', '09:00', '9999-12-31T14:00:00.000Z'],
    // The evening there is a new year in UTC already.
    ['America/New_York', '9999-12-31', '23:00', '+010000-01-01T04:00:00.000Z'],
  ] as const) {
    setUserTimezone(zone);
    assert.equal(userWallTimeOrLaterToIso(day, time), instant, `${zone} ${day} ${time}`);
  }
});

/** How many formatters `work` makes. */
function formattersMade(work: () => void): number {
  const real = Intl.DateTimeFormat;
  let made = 0;
  Intl.DateTimeFormat = new Proxy(real, { construct(target, args) { made += 1; return Reflect.construct(target, args); } });
  try { work(); } finally { Intl.DateTimeFormat = real; }
  return made;
}

test('a list of messages is compared by day with one formatter', () => {
  setUserTimezone('Pacific/Auckland');
  assert.equal(formattersMade(() => {
    for (let i = 0; i < 200; i++) isSameDay('2026-07-18T05:45:00.000Z', '2026-07-18T06:45:00.000Z');
  }), 1);
});

test('a changed time zone counts at once, and so does changing it back', () => {
  const [late, later] = ['2026-07-18T23:30:00.000Z', '2026-07-19T00:30:00.000Z'];
  for (let round = 0; round < 2; round++) {
    setUserTimezone('UTC');
    assert.equal(isSameDay(late, later), false);
    assert.equal(formatDayLabel(late), 'Saturday, Jul 18');
    setUserTimezone('Asia/Kolkata');
    assert.equal(isSameDay(late, later), true);
    assert.equal(formatDayLabel(late), 'Sunday, Jul 19');
  }
});

test('a zone the browser does not know throws each time, and the next known one works', () => {
  setUserTimezone('UTC');
  for (let i = 0; i < 2; i++) assert.throws(() => formatTimeWithSenderZone('2026-07-18T05:45:00.000Z', 'Nowhere/Land'), RangeError);
  assert.equal(formatTimeWithSenderZone('2026-07-18T05:45:00.000Z', 'Asia/Kolkata', 'Asha'), "5:45 AM UTC · 11:15 AM GMT+5:30 (Asha's time)");
});

test('at most 100 formatters are kept', () => {
  setUserTimezone('UTC');
  const at = '2026-07-18T05:45:00.000Z';
  const zones = Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC').slice(0, 150);
  const shown = zones.map((zone) => formatTimeWithSenderZone(at, zone));
  assert.equal(formattersMade(() => { formatTimeWithSenderZone(at, zones.at(-1)); }), 0, 'the newest is kept');
  assert.equal(formattersMade(() => { formatTimeWithSenderZone(at, zones[0]); }), 1, 'the oldest is not');
  assert.deepEqual(zones.map((zone) => formatTimeWithSenderZone(at, zone)), shown);
});
