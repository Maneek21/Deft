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
