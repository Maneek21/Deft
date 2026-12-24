import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createReminderFromArgs, readReminder, REMINDER_HELP, REMINDER_UNCLEAR, REMINDER_ZONE, reminderSetNotice } from './reminder-command';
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

/** What is typed, when it fires (minutes from now, or New York wall time) or why nothing is set, and the words kept. */
const TABLE: ReadonlyArray<readonly [typed: string, at: number | string, text?: string]> = [
  // A duration, and every other word.
  ['30m check email', 30, 'check email'],
  ['20min check email', 20, 'check email'],
  ['1h call Kai', 60, 'call Kai'],
  ['2hrs call Kai', 120, 'call Kai'],
  ['1h30m call Kai', 90, 'call Kai'],
  ['1h 30m call Kai', 90, 'call Kai'],
  ['In 2 hours call Kai', 120, 'call Kai'],
  ['30 minutes check\nemail', 30, 'check\nemail'],
  ['30m', 30, 'Reminder'],
  // A number after it that is no more of the duration.
  ['30m 1:1 with Kai', 30, '1:1 with Kai'],
  ['30m 2027 budget', 30, '2027 budget'],
  ['30m 2nd draft', 30, '2nd draft'],
  ['30m 3 things to check', 30, '3 things to check'],
  ['30m 10-minute stretch', 30, '10-minute stretch'],
  ['30m 3d model', 30, '3d model'],
  ['30m and 3 things', 30, 'and 3 things'],
  ['1h 30m 2 reports', 90, '2 reports'],
  ['1h 1:1 with Kai', 60, '1:1 with Kai'],
  ['1h 2027 budget', 60, '2027 budget'],
  ['1h 2nd draft', 60, '2nd draft'],
  ['1h 100 letters', 60, '100 letters'],
  ['1h 10:30 call with Kai', 60, '10:30 call with Kai'],
  // More of the duration.
  ['5m 30s check mail', REMINDER_UNCLEAR],
  ['30m and 10s tea', REMINDER_UNCLEAR],
  ['30m 10s', REMINDER_UNCLEAR],
  ['30m 1h30m tea', REMINDER_UNCLEAR],
  ['30m, 10 seconds tea', REMINDER_UNCLEAR],
  ['1h 30m 20s tea', REMINDER_UNCLEAR],
  ['1h 30 check mail', REMINDER_UNCLEAR],
  ['1h 30', REMINDER_UNCLEAR],
  ['1h 30, check mail', REMINDER_UNCLEAR],
  ['1 hour and 30 minutes call Kai', REMINDER_UNCLEAR],
  ['1 hour, 30 minutes call Kai', REMINDER_UNCLEAR],
  ['1 hour and a half call Kai', REMINDER_UNCLEAR],
  ['1h 30 min. tea', REMINDER_UNCLEAR],
  // A sign after the time is no part of the text.
  ['30m, call Kai', 30, 'call Kai'],
  ['30m,call Kai', 30, 'call Kai'],
  ['30m: 1:1 with Kai', 30, '1:1 with Kai'],
  ['30m - call Kai', 30, 'call Kai'],
  ['1h – call Kai', 60, 'call Kai'],
  ['30m- call Kai', 30, 'call Kai'],
  ['30m :smile: call', 30, ':smile: call'],
  ['30m\n- milk\n- eggs', 30, '- milk\n- eggs'],
  ['30m. call Kai', REMINDER_HELP],
  ['30m-run', REMINDER_UNCLEAR],
  ['30m:15 tea', REMINDER_UNCLEAR],
  ['tomorrow, check email', '2026-12-25 09:00', 'check email'],
  ['tomorrow. Check email', '2026-12-25 09:00', 'Check email'],
  ['tomorrow: check email', '2026-12-25 09:00', 'check email'],
  ['tomorrow - check email', '2026-12-25 09:00', 'check email'],
  ['tomorrow noon, check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow at noon, check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow noon. Check email', '2026-12-25 12:00', 'Check email'],
  ['tomorrow noon: check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow noon - check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow noon—check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow, noon, check email', '2026-12-25 12:00', 'check email'],
  ['noon, tomorrow, check email', '2026-12-25 12:00', 'check email'],
  ['tomorrow 9am, call Kai', '2026-12-25 09:00', 'call Kai'],
  ['tomorrow 9am,call Kai', '2026-12-25 09:00', 'call Kai'],
  ['tomorrow 9am. call Kai', '2026-12-25 09:00', 'call Kai'],
  ['tomorrow 9am- call', '2026-12-25 09:00', 'call'],
  ['tomorrow 9am -call', '2026-12-25 09:00', 'call'],
  ['tomorrow, 3pm call Kai', '2026-12-25 15:00', 'call Kai'],
  ['3pm: call Kai', '2026-12-24 15:00', 'call Kai'],
  ['3pm:call Kai', '2026-12-24 15:00', 'call Kai'],
  ['3pm tomorrow, call Kai', '2026-12-25 15:00', 'call Kai'],
  ['3pm: 4pm call with Kai', '2026-12-24 15:00', '4pm call with Kai'],
  ['15:30, call Kai', '2026-12-24 15:30', 'call Kai'],
  ['15:30. Call Kai', '2026-12-24 15:30', 'Call Kai'],
  ['3:30 pm, call Kai', '2026-12-24 15:30', 'call Kai'],
  ['3:30 p.m., call Kai', '2026-12-24 15:30', 'call Kai'],
  ['tomorrow 3:30 p.m., call Kai', '2026-12-25 15:30', 'call Kai'],
  ['3:30, p.m. call Kai', REMINDER_UNCLEAR],
  ['tomorrow: 3pm call Kai', REMINDER_UNCLEAR],
  ['3pm - tomorrow call Kai', REMINDER_UNCLEAR],
  ['3pm - 4pm standup', REMINDER_UNCLEAR],
  ['9am-10am standup', REMINDER_UNCLEAR],
  ['15:30-16:00 standup', REMINDER_UNCLEAR],
  ['15:30:20 tea', REMINDER_UNCLEAR],
  ['tomorrow noon-ish call Kai', REMINDER_UNCLEAR],
  ['tomorrow noonish call Kai', REMINDER_UNCLEAR],
  // A part of the day is not a time.
  ...['midday', 'midnight', 'morning', 'afternoon', 'evening', 'night'].flatMap((part) => [`tomorrow ${part} call Kai`, `tomorrow ${part}, call Kai`,
    `tomorrow, ${part}: call Kai`, `today ${part} call Kai`, `tomorrow at ${part}`].map((typed) => [typed, REMINDER_UNCLEAR] as const)),
  ['tomorrow in the morning call Kai', REMINDER_UNCLEAR],
  ['tomorrow early morning call Kai', REMINDER_UNCLEAR],
  ['midnight call Kai', REMINDER_HELP],
  ['tomorrow nightly build', '2026-12-25 09:00', 'nightly build'],
  ['tomorrow say good morning', '2026-12-25 09:00', 'say good morning'],
  // A day, and a number that is or is not a time.
  ['tomorrow check email', '2026-12-25 09:00', 'check email'],
  ['tomorrow call Kai', '2026-12-25 09:00', 'call Kai'],
  ['tomorrow call Kai at 3', '2026-12-25 09:00', 'call Kai at 3'],
  ['tomorrow 2027 budget', '2026-12-25 09:00', '2027 budget'],
  ['tomorrow 2nd draft', '2026-12-25 09:00', '2nd draft'],
  ['tomorrow 1:1 with Kai', '2026-12-25 09:00', '1:1 with Kai'],
  ['tomorrow 5-year plan', '2026-12-25 09:00', '5-year plan'],
  ['tomorrow 9am 2 reports', '2026-12-25 09:00', '2 reports'],
  ['tomorrow at 9 call Kai', REMINDER_UNCLEAR],
  ['tomorrow 3 check mail', REMINDER_UNCLEAR],
  ['tomorrow 3, check mail', REMINDER_UNCLEAR],
  ['tomorrow 2 reports', REMINDER_UNCLEAR],
  ['tomorrow 25:00 call Kai', REMINDER_HELP],
  ['tomorrow 9:75 call Kai', REMINDER_HELP],
  ['tomorrow 9.30am call Kai', REMINDER_UNCLEAR],
  ['tomorrow 9h30 call Kai', REMINDER_UNCLEAR],
  ['tomorrow 9p call Kai', REMINDER_UNCLEAR],
  ['tomorrow 0730 call Kai', REMINDER_UNCLEAR],
  ['tomorrow 9-10 standup', REMINDER_UNCLEAR],
  ['tomorrow 12 noon call Kai', REMINDER_UNCLEAR],
  ['today 3 check mail', REMINDER_UNCLEAR],
  ['today check email', REMINDER_HELP],
  ['tomorrow 13pm call Kai', REMINDER_HELP],
  // A clock time.
  ['tomorrow 9am check email', '2026-12-25 09:00', 'check email'],
  ['tomorrow at 5:30 pm check email', '2026-12-25 17:30', 'check email'],
  ['9am tomorrow check email', '2026-12-25 09:00', 'check email'],
  ['today at 15:30 check email', '2026-12-24 15:30', 'check email'],
  ['3pm check email', '2026-12-24 15:00', 'check email'],
  // 9 AM has passed today: the next one.
  ['9am check email', '2026-12-25 09:00', 'check email'],
  ['12am sleep', '2026-12-25 00:00', 'sleep'],
  ['tomorrow 3:30 p.m. call Kai', '2026-12-25 15:30', 'call Kai'],
  ['3:30 p.m. call Kai', '2026-12-24 15:30', 'call Kai'],
  ['today 5:00 p.m. check', '2026-12-24 17:00', 'check'],
  ['tomorrow at 9:30 A.M. call Kai', '2026-12-25 09:30', 'call Kai'],
  ['3 P.M. tomorrow call Kai', '2026-12-25 15:00', 'call Kai'],
  ['3PM call Kai', '2026-12-24 15:00', 'call Kai'],
  ['tomorrow 3p.m. p.m. report', '2026-12-25 15:00', 'p.m. report'],
  ['tomorrow noon', '2026-12-25 12:00', 'Reminder'],
  ['tomorrow at Noon call Kai', '2026-12-25 12:00', 'call Kai'],
  ['noon tomorrow call Kai', '2026-12-25 12:00', 'call Kai'],
  ['today noon call Kai', '2026-12-24 12:00', 'call Kai'],
  // A 24-hour time, and a half of the day after it.
  ['15:30 a call with Kai', '2026-12-24 15:30', 'a call with Kai'],
  ['15:30 plan the week', '2026-12-24 15:30', 'plan the week'],
  ['15:30 p.s. for Kai', '2026-12-24 15:30', 'p.s. for Kai'],
  ['15:30 a.k.a. list', '2026-12-24 15:30', 'a.k.a. list'],
  ['tomorrow 15:30 p-value check', '2026-12-25 15:30', 'p-value check'],
  ['3:30 p. m. call Kai', REMINDER_UNCLEAR],
  ['3:30 p call Kai', REMINDER_UNCLEAR],
  ['3:30 p. call Kai', REMINDER_UNCLEAR],
  ['3:30 a. call Kai', REMINDER_UNCLEAR],
  ['3:30 tomorrow p.m. call Kai', REMINDER_UNCLEAR],
  ['tomorrow 12:00 midnight call Kai', REMINDER_UNCLEAR],
  ['13:30 a.m. tea', REMINDER_HELP],
  // A full stop with a letter right after it is part of a word.
  ...['tomorrow.io demo', 'noon.com order', '3pm.pdf review', '9am.tomorrow check', '15:30.txt review'].map((typed) => [typed, REMINDER_HELP] as const),
  ['tomorrow.', '2026-12-25 09:00', 'Reminder'],
  ['tomorrow 3pm.pdf review', REMINDER_UNCLEAR],
  // A time zone after a clock time.
  ...['3pm EST call Kai', 'tomorrow 9am UTC deploy', '14:00 GMT check', '3pm UTC+2 call Kai', '3pm GMT-5 call Kai', '3pm UTC+05:30 call Kai', '3pm +02:00 call', '3pm -05:00 call', '3pm +0530 call', '3pm +02 call',
    '9am tomorrow EST call Kai', '9am EST tomorrow call Kai', 'tomorrow noon CET, call Kai', '3:30 p.m. PST: call Kai', '3pm, EST call Kai', '3pm (EST) call Kai', '3pm EST', 'today 9am EST call Kai',
    ...'UTC GMT EST EDT CST CDT MST MDT PST PDT CET CEST BST IST JST KST AEST AEDT NZST NZDT SGT HKT'.split(' ').map((zone) => `tomorrow 9am ${zone} call Kai`)].map((typed) => [typed, REMINDER_ZONE] as const),
  ['9am ist Meeting', '2026-12-25 09:00', 'ist Meeting'],
  ['3pm IT review', '2026-12-24 15:00', 'IT review'],
  ['3pm ESTATE papers', '2026-12-24 15:00', 'ESTATE papers'],
  ['3pm EST-based team', '2026-12-24 15:00', 'EST-based team'],
  ['3pm: UTC migration', '2026-12-24 15:00', 'UTC migration'],
  ['3pm +1 for lunch', '2026-12-24 15:00', '+1 for lunch'],
  ['3pm +44 20 7946 0000', '2026-12-24 15:00', '+44 20 7946 0000'],
  ['tomorrow UTC deploy', '2026-12-25 09:00', 'UTC deploy'],
  ['1h UTC deploy', 60, 'UTC deploy'],
  // A list on the next lines, and a range without its end.
  ['tomorrow\n- 9am standup\n- 2pm sync', '2026-12-25 09:00', '- 9am standup\n- 2pm sync'],
  ['3pm\n- 4pm standup', '2026-12-24 15:00', '- 4pm standup'],
  ['3pm - 4', REMINDER_UNCLEAR],
  ['3pm – 4', REMINDER_UNCLEAR],
  ['3pm - 4 reports', '2026-12-24 15:00', '4 reports'],
  // Only 0 to 59 may be the minutes of an hour.
  ['1h 99 bottles', 60, '99 bottles'],
  ['1h 60 bottles', 60, '60 bottles'],
  ['1h 59 bottles', REMINDER_UNCLEAR],
  ...['3pm tomorrow.io demo', '3pm tomorrow.Call Kai', '3 p.m. tomorrow.Call Kai'].map((typed) => [typed, REMINDER_HELP] as const),
  // A word before the time, and a day of the week after it.
  ...['tomorrow @ 3pm call Kai', 'tomorrow @3pm call Kai', 'tomorrow by 3pm call Kai', 'tomorrow around 3:30pm call Kai', 'tomorrow after 3 pm call Kai', 'tomorrow before noon call Kai', 'tomorrow from 3pm call Kai',
    'tomorrow (3pm) call Kai', '3pm Friday call Kai', '3pm on Monday call Kai', '15:30, next Tuesday call Kai'].map((typed) => [typed, REMINDER_UNCLEAR] as const),
  ['tomorrow after lunch call Kai', '2026-12-25 09:00', 'after lunch call Kai'],
  ['tomorrow @Kai review', '2026-12-25 09:00', '@Kai review'],
  ["3pm Friday's report", '2026-12-24 15:00', "Friday's report"],
  ['tomorrow 3pm Friday report', '2026-12-25 15:00', 'Friday report'],
  // No time.
  ...['check email', 'someday call Kai', '', '0m tea', '30 check email', '5 months review', 'tomorrowish call Kai', '999999999999999h tea']
    .map((typed) => [typed, REMINDER_HELP] as const),
];

test('what is typed gives its time and its text, or sets nothing', () => {
  setUserTimezone('America/New_York');
  for (const [typed, at, text] of TABLE) {
    const expected = text === undefined ? at
      : [typeof at === 'number' ? after(at) : new Date(`${at.replace(' ', 'T')}:00-05:00`).toISOString(), text];
    assert.deepEqual(read(typed), expected, typed);
  }
  assert.equal(read('today 9am check email'), 'That time has already passed. Try a later one.');
  assert.equal(interceptsBare('remind'), true, '/remind alone asks when, and is not posted');
  // The same moment is already the 25th in Kiritimati.
  setUserTimezone('Pacific/Kiritimati');
  assert.deepEqual(read('tomorrow 9am check email'), ['2026-12-25T19:00:00.000Z', 'check email']);
});

test('a refusal names two forms, and both are read', () => {
  setUserTimezone('America/New_York');
  for (const message of [REMINDER_HELP, REMINDER_UNCLEAR]) {
    const forms = [...message.matchAll(/"\/remind ([^"]+)"/g)].map((match) => match[1]!);
    assert.equal(forms.length, 2, message);
    for (const form of forms) assert.equal((read(form) as string[])[1], 'check email', form);
  }
});

test('a time zone is answered with a form that is read', () => {
  setUserTimezone('America/New_York');
  assert.match(REMINDER_ZONE, /your own time zone/);
  assert.deepEqual(read(/"\/remind ([^"]+)"/.exec(REMINDER_ZONE)![1]!), ['2026-12-25T20:00:00.000Z', 'check email']);
});

test('an ordinary text never changes the time before it and never loses a word', () => {
  setUserTimezone('America/New_York');
  const times = ['30m', 'in 2 hours', '1h', '1h30m', '1h 30m', '45 minutes', 'tomorrow', 'tomorrow 9am', 'tomorrow at 5:30 pm', 'tomorrow noon',
    'tomorrow 15:30', '3pm', '3:30 p.m.', '15:30', 'noon', 'at 4pm', '9am tomorrow', 'today at 16:00'];
  const signs = [' ', ', ', ': ', ' - ', ' – ', '- ', ','];
  const starts = ['call Kai', 'check email', 'plan the week', 'a call with Kai', 'and then lunch', 'p.s. for Kai', 'a.k.a. list', 'send', 'Meet', 'minutes of the meeting',
    'half of the list', 'nightly build', 'most important first', 'PM review', 'the 9am call', 'hours sheet', '2nd draft', '2027 budget', '1:1 with Kai', '100 letters', '"quoted" words', '(maybe) tea'];
  const words = ['report', '2', 'at', '3pm', 'tomorrow', 'noon', 'and', '30m', 'Kai,', '- list', 'e.g.', '1:1', 'été', '🙂', 'p.m.', '10', 'minutes'];
  // The same made-up order each run.
  let seed = 20261224;
  const pick = <T,>(list: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]!; };
  for (let run = 0; run < 5000; run += 1) {
    const time = pick(times);
    const text = [pick(starts), ...Array.from({ length: run % 4 }, () => pick(words))].join(' ');
    const sign = pick(signs);
    // A digit right after a sign ("30m,2 reports") may be part of the time.
    const typed = `${time}${sign === ',' && /^\d/.test(text) ? ', ' : sign}${text}`;
    // "15:30 PM" says a half of the day.
    if (/\d:\d\d$/.test(time) && text.startsWith('PM')) { assert.equal(readReminder(typed, NOW).ok, false, typed); continue; }
    assert.deepEqual(read(typed), [(read(time) as string[])[0], text], typed);
  }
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
  await assert.rejects(createReminderFromArgs(api as never, '1h 30 call Kai'), { message: REMINDER_UNCLEAR });
  // The palette's words have no command in front, and neither do its examples.
  await assert.rejects(createReminderFromArgs(api as never, 'someday call Kai', ''), { message: 'When? Try "30m check email" or "tomorrow 9am check email".' });
  await assert.rejects(createReminderFromArgs(api as never, '1h 30 call Kai', ''), { message: 'That time is not clear. Try "1h30m check email" or "tomorrow 3pm check email".' });
  assert.equal(sent.length, 0);
  assert.match(await createReminderFromArgs(api as never, '30m check email'), /^Reminder set for .+ at .+: "check email"$/);
  assert.deepEqual([sent.length, (sent[0] as [string, { content: string }])[0], (sent[0] as [string, { content: string }])[1].content], [1, '/api/reminders', 'check email']);
  answer = new Response('{"error":"The reminder limit is reached."}', { status: 409 });
  await assert.rejects(createReminderFromArgs(api as never, '30m tea'), { message: 'The reminder limit is reached.' });
});
