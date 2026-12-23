import assert from 'node:assert/strict';
import test from 'node:test';
import { beginSend, endSend, withPendingSends } from '../lib/pending-sends';

const at = (second: number) => new Date(Date.UTC(2026, 9, 22, 11, 0, second)).toISOString();
const row = (id: string, user_id: string, second: number) => ({ id, user_id, created_at: at(second) });
const place = { spaceId: 's1', scope: 'me' };
const shown = [row('a', 'other', 1), row('b', 'me', 2)];
const drawn = (...args: Parameters<typeof withPendingSends>) => withPendingSends(...args).map((message) => message.id);

test('it stands at the end, and what others say meanwhile stands above it', () => {
  const send = beginSend(row('p', 'me', 5), shown, place);
  assert.deepEqual(drawn(shown, [send]), ['a', 'b', 'p']);
  assert.deepEqual(drawn([...shown, row('c', 'other', 6)], [send]), ['a', 'b', 'c', 'p']);
});

test('the saved message, come before the answer, waits behind it and keeps its place', () => {
  const send = beginSend(row('p', 'me', 5), shown, place);
  const list = [...shown, row('saved', 'me', 6), row('c', 'other', 7)];
  assert.deepEqual(drawn(list, [send]), ['a', 'b', 'p', 'c']);
  assert.deepEqual(drawn(list, endSend([send], 'p', 'saved')), ['a', 'b', 'saved', 'c']);
});

test('own messages from before it are history, also when a read brings them now', () => {
  const send = beginSend(row('p', 'me', 5), shown, place);
  assert.deepEqual(drawn([row('old', 'me', 0), ...shown], [send]), ['old', 'a', 'b', 'p']);
});

test('two at once keep their order; the one answered for shows', () => {
  const one = beginSend(row('p1', 'me', 5), shown, place);
  const two = beginSend(row('p2', 'me', 6), shown, place);
  assert.deepEqual(drawn(shown, [one, two]), ['a', 'b', 'p1', 'p2']);
  const list = [...shown, row('saved1', 'me', 6)];
  assert.deepEqual(drawn(list, [one, two]), ['a', 'b', 'p1', 'p2']);
  assert.deepEqual(drawn(list, endSend([one, two], 'p1', 'saved1')), ['a', 'b', 'saved1', 'p2']);
});

test('a browser clock behind the server\'s does not date it before the messages above it', () => {
  assert.equal(beginSend(row('p', 'me', 0), shown, place).message.created_at, at(2));
});

test('sent into an empty list', () => {
  const send = beginSend(row('p', 'me', 5), [], place);
  assert.deepEqual(drawn([row('saved', 'me', 4)], [send]), ['p']);
  assert.equal(withPendingSends(shown, []), shown, 'nothing being sent: the same list');
});
