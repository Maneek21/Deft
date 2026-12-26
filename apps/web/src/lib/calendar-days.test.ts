import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { bucketByDay, eventDaysLabel, eventTimeOnDay, eventTimeRange, type CalEvent } from './calendar';
import { eventSpan } from '@/components/calendar/time-columns';
import { getUserTimezone, setUserTimezone } from './time';

// An event is on every day it lasts into, on the clock of the person looking.
const zone = getUserTimezone();
afterEach(() => setUserTimezone(zone));

const event = (start: string, end: string | null, more: Record<string, unknown> = {}, source = 'native'): CalEvent => ({
  id: 'e', title: 'Trip', source, event_type: 'calendar_event', url: null, timestamp: start, metadata: { start, end, ...more },
});
const march = (from: number, to: number) => ({ from: new Date(2027, 2, from), to: new Date(2027, 2, to) });
const days = (one: CalEvent, visible = march(1, 31)) => [...bucketByDay({ tasks: [], events: [one] }, visible).keys()].map((key) => key.slice(5));

test('a trip with times is on each of its days, whichever calendar it comes from', () => {
  setUserTimezone('America/New_York');
  // 12 March 10:00 to 15 March 16:00 there; the clocks change on the 14th.
  const trip = ['2027-03-12T15:00:00.000Z', '2027-03-15T20:00:00.000Z'] as const;
  for (const source of ['native', 'ics', 'google_calendar']) assert.deepEqual(days(event(...trip, {}, source)), ['03-12', '03-13', '03-14', '03-15'], source);
  assert.deepEqual(days(event(...trip), march(14, 20)), ['03-14', '03-15'], 'only the days in view');
  assert.deepEqual(days(event(...trip), march(16, 20)), []);
});

test('an end at midnight does not take in the next day; the days are those of the time zone', () => {
  const evening = event('2027-03-12T22:00:00.000Z', '2027-03-13T00:00:00.000Z');
  const night = event('2027-03-12T23:00:00.000Z', '2027-03-13T01:00:00.000Z');
  setUserTimezone('UTC');
  assert.deepEqual(days(evening), ['03-12']);
  assert.deepEqual(days(night), ['03-12', '03-13']);
  setUserTimezone('Asia/Kolkata');
  assert.deepEqual(days(evening), ['03-13']);
  assert.deepEqual(days(night), ['03-13']);
});

test('an all-day event of Deft lasts until the day before its end, in every time zone', () => {
  for (const name of ['America/Los_Angeles', 'Asia/Kathmandu', 'Pacific/Kiritimati']) {
    setUserTimezone(name);
    assert.deepEqual(days(event('2027-03-13T00:00:00.000Z', '2027-03-16T00:00:00.000Z', { allDay: true })), ['03-13', '03-14', '03-15'], name);
    assert.deepEqual(days(event('2027-03-13T00:00:00.000Z', '2027-03-14T00:00:00.000Z', { allDay: true })), ['03-13'], name);
  }
});

test('without a usable end an event is on its first day', () => {
  setUserTimezone('UTC');
  for (const end of [null, 'later', '2027-03-11T10:00:00.000Z', '2027-03-12T10:00:00.000Z']) assert.deepEqual(days(event('2027-03-12T10:00:00.000Z', end)), ['03-12'], String(end));
});

test('the last day is named, and a day that is not the first does not repeat the start', () => {
  setUserTimezone('UTC');
  const trip = event('2027-03-12T10:00:00.000Z', '2027-03-14T16:00:00.000Z');
  assert.equal(eventDaysLabel(trip), 'Friday, March 12, 2027 – Sunday, March 14, 2027');
  assert.equal(eventTimeRange(trip), 'Mar 12, 10:00 AM – Mar 14, 4:00 PM');
  assert.deepEqual(['2027-03-12', '2027-03-13', '2027-03-14'].map((day) => eventTimeOnDay(trip, day)), ['10:00 AM', 'All day', 'Until 4:00 PM']);
  const allDay = event('2027-03-12T00:00:00.000Z', '2027-03-15T00:00:00.000Z', { allDay: true });
  assert.equal(eventDaysLabel(allDay), 'Friday, March 12, 2027 – Sunday, March 14, 2027');
  assert.equal(eventTimeRange(allDay), 'Mar 12 – Mar 14, all day');
  const meeting = event('2027-03-12T10:00:00.000Z', '2027-03-12T11:00:00.000Z');
  assert.equal(eventDaysLabel(meeting), 'Friday, March 12, 2027');
  assert.equal(eventTimeRange(meeting), '10:00 AM – 11:00 AM');
  assert.equal(eventTimeRange(event('2027-03-12T00:00:00.000Z', '2027-03-13T00:00:00.000Z', { allDay: true })), 'All day');
  assert.equal(eventTimeRange(event('2027-03-12T10:00:00.000Z', null)), '10:00 AM');
});

test('in the hours of a day an event takes only the part that is on it', () => {
  setUserTimezone('America/New_York');
  const trip = { start: '2027-03-13T15:00:00.000Z', end: '2027-03-15T20:00:00.000Z' };
  assert.deepEqual(eventSpan(trip, '2027-03-13'), { startMin: 600, durationMin: 840 });
  assert.deepEqual(eventSpan(trip, '2027-03-14'), { startMin: 0, durationMin: 1440 });
  assert.deepEqual(eventSpan(trip, '2027-03-15'), { startMin: 0, durationMin: 960 });
  assert.deepEqual(eventSpan({ start: '2027-03-12T15:00:00.000Z', end: '2027-03-12T16:00:00.000Z' }, '2027-03-12'), { startMin: 600, durationMin: 60 });
  assert.deepEqual(eventSpan({ start: '2027-03-12T15:00:00.000Z', end: '2027-03-12T15:00:00.000Z' }, '2027-03-12'), { startMin: 600, durationMin: 30 });
  assert.deepEqual(eventSpan({ start: '2027-03-12T15:00:00.000Z' }, '2027-03-12'), { startMin: 600, durationMin: 60 });
  // Until midnight.
  assert.deepEqual(eventSpan({ start: '2027-03-13T04:00:00.000Z', end: '2027-03-13T05:00:00.000Z' }, '2027-03-12'), { startMin: 1380, durationMin: 60 });
});
