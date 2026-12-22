import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { REMINDER_CHOICES, reminderTime } from '../lib/message-reminders';
import { getUserTimezone, setUserTimezone } from '../lib/time';

const originalZone = getUserTimezone();
afterEach(() => setUserTimezone(originalZone));

const tomorrow = REMINDER_CHOICES.find(choice => choice.minutes === null)!;
for (const [zone, now, expected] of [
  // The profile is already in January, or still in December.
  ['Pacific/Kiritimati', '2026-12-31T11:30:00Z', '2027-01-01T19:00:00.000Z'],
  ['America/Los_Angeles', '2027-01-01T02:30:00Z', '2027-01-01T17:00:00.000Z'],
  // The offset changes overnight in both directions.
  ['America/New_York', '2026-03-08T04:30:00Z', '2026-03-08T13:00:00.000Z'],
  ['America/New_York', '2026-10-31T04:30:00Z', '2026-11-01T14:00:00.000Z'],
] as const) {
  test(`Tomorrow 9 AM follows the profile in ${zone} from ${now}`, () => {
    setUserTimezone(zone);
    assert.equal(reminderTime(tomorrow, new Date(now)).toISOString(), expected);
  });
}

test('relative reminders still use elapsed minutes across a clock change', () => {
  setUserTimezone('America/New_York');
  const now = new Date('2026-03-08T06:55:00Z');
  for (const choice of REMINDER_CHOICES) {
    if (choice.minutes !== null) assert.equal(reminderTime(choice, now).getTime(), now.getTime() + choice.minutes * 60_000);
  }
});
