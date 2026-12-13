import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isStandupDue,
  localClockAt,
  meetingPrepRunKey,
  meetingPrepWindow,
  standupRunKey,
} from '../src/lib/automation-schedule.js';

test('standup due time follows the organization timezone', () => {
  const before = new Date('2026-07-18T03:29:00.000Z'); // 08:59 in Kolkata
  const due = new Date('2026-07-18T03:30:00.000Z'); // 09:00 in Kolkata
  assert.equal(isStandupDue(before, 'Asia/Kolkata').due, false);
  assert.deepEqual(isStandupDue(due, 'Asia/Kolkata'), {
    due: true,
    dateKey: '2026-07-18',
  });
});

test('a delayed worker catches up later in the same local day', () => {
  const noon = new Date('2026-07-18T06:30:00.000Z');
  assert.equal(isStandupDue(noon, 'Asia/Kolkata').due, true);
});

test('a workspace created after the standup time has its first standup the next day', () => {
  const tz = 'Asia/Kolkata';
  const at = (iso: string) => new Date(iso);
  const created = at('2026-07-18T05:00:00.000Z'); // 10:30 in Kolkata
  assert.equal(isStandupDue(at('2026-07-18T05:05:00.000Z'), tz, created).due, false, 'minutes later');
  assert.equal(isStandupDue(at('2026-07-18T18:29:00.000Z'), tz, created).due, false, '23:59 the same day');
  assert.equal(isStandupDue(at('2026-07-18T18:31:00.000Z'), tz, created).due, false, '00:01 the next day, before 09:00');
  assert.equal(isStandupDue(at('2026-07-19T03:30:00.000Z'), tz, created).due, true, '09:00 the next day');
  assert.equal(isStandupDue(at('2026-07-18T05:05:00.000Z'), tz, at('2026-07-18T03:29:00.000Z')).due, true, 'created at 08:59');
  assert.equal(isStandupDue(at('2026-07-18T05:05:00.000Z'), tz, at('2026-07-17T05:00:00.000Z')).due, true, 'created the day before');
});

test('invalid timezone is a clean no-op', () => {
  assert.equal(localClockAt(new Date(), 'Mars/Olympus_Mons'), null);
});

test('automation keys are stable and scoped to their intended output', () => {
  assert.equal(
    standupRunKey('org-1', '2026-07-18'),
    'standup:org-1:2026-07-18',
  );
  assert.equal(
    meetingPrepRunKey('event-1', new Date('2026-07-18T10:00:00.000Z')),
    'meeting-prep:event-1:2026-07-18T10:00:00.000Z',
  );
});

test('meeting prep scan has no cadence gap', () => {
  const now = new Date('2026-07-18T10:00:00.000Z');
  const { from, to } = meetingPrepWindow(now);
  assert.equal(from.toISOString(), '2026-07-18T10:00:00.000Z');
  assert.equal(to.toISOString(), '2026-07-18T10:30:00.000Z');
});
