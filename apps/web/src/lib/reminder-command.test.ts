import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createReminderFromArgs, readReminder, REMINDER_HELP, reminderSetNotice } from './reminder-command';
import { interceptsBare } from './slash-command-gate';
import { getUserTimezone, setUserTimezone } from './time';

const originalZone = getUserTimezone();
afterEach(() => setUserTimezone(originalZone));

/** 24 December 2026, 10:00 in New York. */
const NOW = new Date('2026-12-24T15:00:00.000Z');
const read = (args: string, now = NOW) => {
  const result = readReminder(args, now);
  return result.ok ? [result.at.toISOString(), result.text] : result.message;
};
const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

test('a duration sets that long from now and keeps every other word', () => {
  setUserTimezone('America/New_York');
  for (const [args, minutes, text] of [
    ['30m check email', 30, 'check email'],
    ['20min check email', 20, 'check email'],
    ['1h call Kai', 60, 'call Kai'],
    ['2hrs call Kai', 120, 'call Kai'],
    ['1h30m call Kai', 90, 'call Kai'],
    ['1h 30m call Kai', 90, 'call Kai'],
    ['In 2 hours call Kai', 120, 'call Kai'],
    ['30 minutes check\nemail', 30, 'check\nemail'],
    ['30m', 30, 'Reminder'],
  ] as const) assert.deepEqual(read(args), [after(minutes), text], args);
});

test('words that are no time set nothing and say what works', () => {
  setUserTimezone('America/New_York');
  for (const args of ['check email', 'someday call Kai', '', '0m tea', '30 check email', '5 months review', 'today check email',
    'tomorrow at 9 call Kai', 'tomorrow 25:00 call Kai', 'tomorrow 9:75 call Kai', 'tomorrow 13pm call Kai', 'tomorrow 9.30am call Kai',
    'tomorrow 3 check mail', 'tomorrow 2 reports', 'tomorrow 9-10 standup', 'today 3 check mail', 'tomorrow 12 noon call Kai',
    'tomorrow at midnight', 'tomorrow midnight call Kai', 'midnight call Kai', 'tomorrow 12:00 midnight call Kai',
    '3:30 p. m. call Kai', '3:30 p call Kai', '3:30 pm, call Kai', '3:30 p.m., call Kai', 'tomorrow 3:30 p.m., call Kai', '3:30 tomorrow p.m. call Kai', '13:30 a.m. tea',
    '1h 30 check mail', '5m 30s check mail', '1 hour and 30 minutes call Kai', '1h 30m 20s tea', '1h 30 min. tea',
    'tomorrowish call Kai', '999999999999999h tea']) {
    assert.equal(read(args), REMINDER_HELP, args);
  }
  assert.equal(REMINDER_HELP, 'When? Try "/remind 30m check email" or "/remind tomorrow 9am check email".');
  assert.equal(interceptsBare('remind'), true, '/remind alone asks when, and is not posted');
});

test('a day and a clock time are read in the time zone of the profile', () => {
  setUserTimezone('America/New_York');
  for (const [args, at, text] of [
    ['tomorrow check email', '2026-12-25T14:00:00.000Z', 'check email'],
    ['tomorrow 9am check email', '2026-12-25T14:00:00.000Z', 'check email'],
    ['tomorrow at 5:30 pm check email', '2026-12-25T22:30:00.000Z', 'check email'],
    ['9am tomorrow check email', '2026-12-25T14:00:00.000Z', 'check email'],
    ['today at 15:30 check email', '2026-12-24T20:30:00.000Z', 'check email'],
    ['3pm check email', '2026-12-24T20:00:00.000Z', 'check email'],
    // 9 AM has passed today: the next one.
    ['9am check email', '2026-12-25T14:00:00.000Z', 'check email'],
    ['12am sleep', '2026-12-25T05:00:00.000Z', 'sleep'],
    ['tomorrow call Kai', '2026-12-25T14:00:00.000Z', 'call Kai'],
    ['tomorrow call Kai at 3', '2026-12-25T14:00:00.000Z', 'call Kai at 3'],
    ['tomorrow 9am 2 reports', '2026-12-25T14:00:00.000Z', '2 reports'],
    ['tomorrow 3:30 p.m. call Kai', '2026-12-25T20:30:00.000Z', 'call Kai'],
    ['3:30 p.m. call Kai', '2026-12-24T20:30:00.000Z', 'call Kai'],
    ['today 5:00 p.m. check', '2026-12-24T22:00:00.000Z', 'check'],
    ['tomorrow at 9:30 A.M. call Kai', '2026-12-25T14:30:00.000Z', 'call Kai'],
    ['3 P.M. tomorrow call Kai', '2026-12-25T20:00:00.000Z', 'call Kai'],
    ['3PM call Kai', '2026-12-24T20:00:00.000Z', 'call Kai'],
    ['tomorrow 3p.m. p.m. report', '2026-12-25T20:00:00.000Z', 'p.m. report'],
    ['15:30 a call with Kai', '2026-12-24T20:30:00.000Z', 'a call with Kai'],
    ['15:30 plan the week', '2026-12-24T20:30:00.000Z', 'plan the week'],
    ['tomorrow noon', '2026-12-25T17:00:00.000Z', 'Reminder'],
    ['tomorrow at Noon call Kai', '2026-12-25T17:00:00.000Z', 'call Kai'],
    ['noon tomorrow call Kai', '2026-12-25T17:00:00.000Z', 'call Kai'],
    ['today noon call Kai', '2026-12-24T17:00:00.000Z', 'call Kai'],
  ] as const) assert.deepEqual(read(args), [at, text], args);
  assert.equal(read('today 9am check email'), 'That time has already passed. Try a later one.');
  // The same moment is already the 25th in Kiritimati.
  setUserTimezone('Pacific/Kiritimati');
  assert.deepEqual(read('tomorrow 9am check email'), ['2026-12-25T19:00:00.000Z', 'check email']);
});

test('clock times stay clock times when the clocks change', () => {
  setUserTimezone('America/New_York');
  const beforeSpring = new Date('2026-03-07T17:00:00.000Z');
  assert.deepEqual(read('tomorrow 9am tea', beforeSpring), ['2026-03-08T13:00:00.000Z', 'tea']);
  assert.deepEqual(read('24h tea', beforeSpring), ['2026-03-08T17:00:00.000Z', 'tea']);
  assert.equal(read('tomorrow 2:30am tea', beforeSpring), 'The clocks change then, so that time does not exist. Try another one.');
  // Just after midnight on the day the clocks go forward: the next 2:30 is a day later.
  assert.deepEqual(read('2:30am tea', new Date('2026-03-08T05:10:00.000Z')), ['2026-03-09T06:30:00.000Z', 'tea']);
  assert.deepEqual(read('tomorrow 9am tea', new Date('2026-10-31T16:00:00.000Z')), ['2026-11-01T14:00:00.000Z', 'tea']);
});

test('the notice names the day and the time in the time zone of the profile', () => {
  setUserTimezone('America/New_York');
  assert.equal(reminderSetNotice(new Date('2026-12-25T14:00:00.000Z'), 'check email', NOW), 'Reminder set for Friday, Dec 25 at 9:00 AM: "check email"');
  assert.equal(reminderSetNotice(new Date('2027-01-01T14:00:00.000Z'), 'check email', NOW), 'Reminder set for Friday, Jan 1, 2027 at 9:00 AM: "check email"');
  setUserTimezone('Asia/Tokyo');
  assert.match(reminderSetNotice(new Date('2026-12-25T15:30:00.000Z'), 'tea', NOW), /Saturday, Dec 26 at 12:30 AM/);
});

test('one request for a time that is understood, none for one that is not, and a refusal is said', async () => {
  const sent: unknown[] = [];
  let answer = new Response('{}', { status: 201 });
  const api = { post: async (path: string, body?: unknown) => { sent.push([path, body]); return answer; } };
  await assert.rejects(createReminderFromArgs(api as never, 'someday call Kai'), { message: REMINDER_HELP });
  await assert.rejects(createReminderFromArgs(api as never, 'someday call Kai', 'Shorter help'), { message: 'Shorter help' });
  assert.equal(sent.length, 0);
  assert.match(await createReminderFromArgs(api as never, '30m check email'), /^Reminder set for .+ at .+: "check email"$/);
  assert.deepEqual([sent.length, (sent[0] as [string, { content: string }])[0], (sent[0] as [string, { content: string }])[1].content], [1, '/api/reminders', 'check email']);
  answer = new Response('{"error":"The reminder limit is reached."}', { status: 409 });
  await assert.rejects(createReminderFromArgs(api as never, '30m tea'), { message: 'The reminder limit is reached.' });
});
