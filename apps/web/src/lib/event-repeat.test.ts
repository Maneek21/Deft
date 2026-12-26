import assert from 'node:assert/strict';
import test from 'node:test';
import { canRepeat, dayInZone, eventKey, isLateMonthDay, repeatForm, repeatOf, repeatSummary, repeatToSave, wholeEvent, type EventRepeat } from './event-repeat';

const weekly: EventRepeat = { frequency: 'weekly', timezone: 'Europe/Berlin', until: null, count: null, skipped: [] };

test('how an event repeats is said in a few words', () => {
  assert.equal(repeatSummary(weekly), 'Every week');
  assert.equal(repeatSummary({ ...weekly, frequency: 'daily', until: '2026-06-01' }), 'Every day until Jun 1, 2026');
  assert.equal(repeatSummary({ ...weekly, frequency: 'monthly', count: 10 }), 'Every month, 10 times');
  assert.equal(repeatOf({ metadata: { repeat: weekly } }), weekly);
  for (const metadata of [null, {}, { repeat: null }, { repeat: { frequency: 'yearly' } }]) assert.equal(repeatOf({ metadata }), null);
});

test('the form saves what it shows, and says what is missing', () => {
  assert.deepEqual(repeatToSave(repeatForm(null), '2026-03-02', 'UTC'), { repeat: null });
  assert.deepEqual(repeatToSave(repeatForm({ ...weekly, until: '2026-04-01' }), '2026-03-02', 'Asia/Tokyo'),
    { repeat: { frequency: 'weekly', until: '2026-04-01', count: null, timezone: 'Asia/Tokyo' } });
  assert.deepEqual(repeatToSave(repeatForm({ ...weekly, count: 5 }), '2026-03-02', 'UTC'), { repeat: { frequency: 'weekly', until: null, count: 5, timezone: 'UTC' } });
  const form = { ...repeatForm(weekly), ends: 'until' as const };
  assert.deepEqual(repeatToSave(form, '2026-03-02', 'UTC'), { error: 'Choose the last date' });
  assert.deepEqual(repeatToSave({ ...form, until: '2026-03-01' }, '2026-03-02', 'UTC'), { error: 'The last date must not be before the first' });
  for (const count of ['', '0', '366', '2.5', 'x']) assert.ok('error' in repeatToSave({ ...form, ends: 'count', count }, '2026-03-02', 'UTC'), count);
});

test('a day is the one in the time zone asked for', () => {
  assert.deepEqual(['UTC', 'Asia/Tokyo', 'America/New_York'].map((zone) => dayInZone('2026-03-02T23:30:00.000Z', zone)), ['2026-03-02', '2026-03-03', '2026-03-02']);
  assert.equal(dayInZone('2026-03-02T01:00:00.000Z', 'America/New_York'), '2026-03-01');
});

test('an edit is of the whole series, each date has a key of its own, and an accepted invitation cannot repeat', () => {
  const date = { id: 'e', title: 'x', event_type: 'calendar_event', url: null, source: 'native', timestamp: '2026-03-16T09:00:00.000Z', event_date: '2026-03-16',
    series: { start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z' }, metadata: { start: '2026-03-16T09:00:00.000Z', end: '2026-03-16T10:00:00.000Z', repeat: weekly } };
  assert.deepEqual([wholeEvent(date).timestamp, wholeEvent(date).metadata.start, wholeEvent(date).metadata.end],
    ['2026-03-02T09:00:00.000Z', '2026-03-02T09:00:00.000Z', '2026-03-02T10:00:00.000Z']);
  assert.deepEqual([eventKey(date), eventKey({ id: 'e' })], ['e#2026-03-16', 'e']);
  assert.ok(canRepeat(date));
  assert.ok(!canRepeat({ metadata: { start: 'x', source_ref: 'another-app' } }));
  assert.deepEqual(['2026-01-28', '2026-01-29'].map(isLateMonthDay), [false, true]);
});
