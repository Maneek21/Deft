import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForAnswer, eventAnswer, eventNoticeRow, sendEventAnswer } from './event-reply';
import { setUserTimezone } from './time';

const invite = (metadata: Record<string, unknown>, kind = 'event_invite') => ({
  kind, title: 'Invitation: Planning', metadata: { notice: 'invite', start: '2026-12-24T18:00:00.000Z', end: '2026-12-24T19:00:00.000Z', ...metadata },
});

test('the time of a notice is in the reader\'s own time zone', () => {
  setUserTimezone('Asia/Kolkata');
  assert.deepEqual(eventNoticeRow(invite({})), { title: 'Invitation: Planning', body: 'Thursday, December 24, 2026, 11:30 PM – Friday, December 25, 2026, 12:30 AM' });
  setUserTimezone('UTC');
  assert.equal(eventNoticeRow(invite({}))?.body, 'Thursday, December 24, 2026, 6:00 PM – 7:00 PM');
  setUserTimezone('America/New_York');
  assert.equal(eventNoticeRow(invite({ all_day: true, start: '2026-12-24T00:00:00.000Z' }))?.body, 'Thursday, December 24, 2026, all day');
  assert.equal(eventNoticeRow(invite({}, 'reminder')), null);
  assert.equal(eventNoticeRow(invite({ start: 'soon' })), null);
});

test('an answer is asked for until the event is over, and never for a cancelled one', () => {
  const before = Date.parse('2026-12-24T18:30:00.000Z');
  assert.equal(asksForAnswer(invite({}), before), true);
  assert.equal(asksForAnswer(invite({ notice: 'new_time', reply: 'accepted' }), before), true);
  assert.equal(asksForAnswer(invite({}), Date.parse('2026-12-24T19:00:00.000Z')), false);
  assert.equal(asksForAnswer(invite({ notice: 'cancelled' }), before), false);
  assert.equal(asksForAnswer(invite({}, 'event_replies'), before), false);
});

test('an event that repeats says so, and is answered until its last date is over', () => {
  setUserTimezone('UTC');
  assert.equal(eventNoticeRow(invite({ repeats: 'weekly', over_at: null }))?.body, 'Thursday, December 24, 2026, 6:00 PM – 7:00 PM, repeats weekly');
  assert.equal(eventNoticeRow(invite({ repeats: 'daily', over_at: null, all_day: true, start: '2026-12-24T00:00:00.000Z' }))?.body, 'Thursday, December 24, 2026, all day, repeats daily');
  const later = Date.parse('2027-03-01T00:00:00.000Z');
  assert.equal(asksForAnswer(invite({ repeats: 'weekly', over_at: null }), later), true);
  assert.equal(asksForAnswer(invite({ repeats: 'weekly', over_at: '2027-04-01T19:00:00.000Z' }), later), true);
  assert.equal(asksForAnswer(invite({ repeats: 'weekly', over_at: '2027-02-04T19:00:00.000Z' }), later), false);
  assert.equal(asksForAnswer(invite({ notice: 'cancelled', repeats: 'weekly', over_at: null }), later), false);
});

test('only the three answers are read as one', () => {
  assert.equal(eventAnswer('tentative'), 'tentative');
  for (const value of ['needsAction', '', null, undefined, 1]) assert.equal(eventAnswer(value), null);
});

test('a refusal is said in plain words', async () => {
  const answered = (status: number, code?: string) => sendEventAnswer({ post: async () => Response.json({ code }, { status }) } as never, 'e/1', 'accepted');
  assert.equal(await answered(200), null);
  assert.equal(await answered(404, 'NOT_FOUND'), 'You are no longer on this event.');
  assert.equal(await answered(409, 'EVENT_PAST'), 'This event is over.');
  assert.equal(await answered(500), 'That did not go through. Try again.');
  assert.equal(await sendEventAnswer({ post: async () => { throw new Error('offline'); } } as never, 'e', 'accepted'), 'That did not go through. Try again.');
});
