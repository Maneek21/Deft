import assert from 'node:assert/strict';
import test from 'node:test';
import { bucketByDay, type CalEvent } from './calendar';
import { getUserTimezone, setUserTimezone } from './time';

const trip: CalEvent = {
  id: 'trip', title: 'Trip', source: 'ics', event_type: 'calendar_event', url: null,
  timestamp: '2027-03-13T00:00:00.000Z',
  metadata: { all_day: true, end: '2027-03-15T00:00:00.000Z' },
};
const march = (from: number, to: number) => ({ from: new Date(2027, 2, from), to: new Date(2027, 2, to) });

test('an all-day ICS span appears once per visible date up to its exclusive end', () => {
  const before = getUserTimezone();
  try {
    for (const tz of ['America/Los_Angeles', 'Asia/Kathmandu', 'Pacific/Kiritimati']) {
      setUserTimezone(tz);
      const data = { tasks: [], events: [trip, { ...trip }] };
      const buckets = bucketByDay(data, march(12, 16));
      assert.deepEqual([...buckets.keys()], ['2027-03-13', '2027-03-14'], tz);
      for (const bucket of buckets.values()) assert.deepEqual(bucket.events, [trip]);
      assert.deepEqual([...bucketByDay(data, march(14, 14)).keys()], ['2027-03-14']);
      assert.equal(bucketByDay(data, march(15, 16)).size, 0);
      assert.equal(bucketByDay(data, march(11, 12)).size, 0);
    }
  } finally {
    setUserTimezone(before);
  }
});

test('a long subscription event expands only within the requested dates', () => {
  const long = { ...trip, timestamp: '1900-01-01T00:00:00Z', metadata: { all_day: true, end: '9999-12-31' } };
  const data = { tasks: [], events: [long] };
  assert.deepEqual([...bucketByDay(data, march(14, 15)).keys()], ['2027-03-14', '2027-03-15']);
  assert.ok(bucketByDay(data).size <= 47);
});

test('missing, malformed and non-increasing ICS ends keep just the start date', () => {
  for (const end of [null, undefined, {}, 'bad', '2027-04-31', '2027-03-15T12:00:00Z', '2027-03-12', '2027-03-13', '2027-03-14']) {
    const event = { ...trip, metadata: { all_day: true, end } };
    assert.deepEqual([...bucketByDay({ tasks: [], events: [event] }, march(12, 16)).keys()], ['2027-03-13']);
  }
});

test('native all-day and timed events span their days too', () => {
  const native = { ...trip, source: 'native', metadata: { allDay: true, end: trip.metadata.end } };
  const timed = { ...trip, id: 'timed', metadata: { all_day: false, end: trip.metadata.end } };
  const before = getUserTimezone();
  try {
    setUserTimezone('America/Los_Angeles');
    const buckets = bucketByDay({ tasks: [], events: [native, timed] }, march(12, 16));
    // Midnight UTC is 4 PM the day before there, and 5 PM once the clocks have changed.
    assert.deepEqual(buckets.get('2027-03-12')?.events, [timed]);
    assert.deepEqual(buckets.get('2027-03-13')?.events, [native, timed]);
    assert.deepEqual(buckets.get('2027-03-14')?.events, [native, timed]);
    assert.equal(buckets.size, 3);
  } finally {
    setUserTimezone(before);
  }
});
