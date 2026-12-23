import assert from 'node:assert/strict';
import test from 'node:test';
import { beginSend, endSend, withPendingSends } from '../lib/pending-sends';

const at = (second: number) => new Date(Date.UTC(2026, 9, 22, 11, 0, second)).toISOString();
const row = (id: string, user_id: string, second: number, content = 'Hello') => ({ id, user_id, created_at: at(second), content });
const shown = [row('a', 'other', 1), row('b', 'me', 2)];
const drawn = (...args: Parameters<typeof withPendingSends>) => withPendingSends(...args).map((message) => message.id);

test('it stands at the end, and what others say meanwhile stands above it', () => {
  const send = beginSend(row('p', 'me', 5), shown);
  assert.deepEqual(drawn(shown, [send]), ['a', 'b', 'p']);
  assert.deepEqual(drawn([...shown, row('c', 'other', 6)], [send]), ['a', 'b', 'c', 'p']);
});

test('the saved message, come before the answer, waits behind it and keeps its place', () => {
  const send = beginSend(row('p', 'me', 5), shown);
  const list = [...shown, row('saved', 'me', 6), row('c', 'other', 7)];
  assert.deepEqual(drawn(list, [send]), ['a', 'b', 'p', 'c']);
  assert.deepEqual(drawn(list, endSend([send], 'p', 'saved')), ['a', 'b', 'saved', 'c']);
});

test('own messages from before it are history, also when a read brings them now', () => {
  const send = beginSend(row('p', 'me', 5), shown);
  assert.deepEqual(drawn([row('old', 'me', 0), ...shown], [send]), ['old', 'a', 'b', 'p']);
});

test('two at once keep their order; the one answered for shows', () => {
  const one = beginSend(row('p1', 'me', 5), shown);
  const two = beginSend(row('p2', 'me', 6), shown);
  assert.deepEqual(drawn(shown, [one, two]), ['a', 'b', 'p1', 'p2']);
  const list = [...shown, row('saved1', 'me', 6)];
  assert.deepEqual(drawn(list, [one, two]), ['a', 'b', 'p1', 'p2']);
  assert.deepEqual(drawn(list, endSend([one, two], 'p1', 'saved1')), ['a', 'b', 'saved1', 'p2']);
});

test('a browser clock behind the server\'s does not date it before the messages above it', () => {
  assert.equal(beginSend(row('p', 'me', 0), shown).message.created_at, at(2));
});

test('sent into an empty list', () => {
  const send = beginSend(row('p', 'me', 5), []);
  assert.deepEqual(drawn([row('saved', 'me', 4)], [send]), ['p']);
  assert.equal(withPendingSends(shown, []), shown, 'nothing being sent: the same list');
});

test('own messages sent from another tab meanwhile are all drawn, whatever they say', () => {
  const send = beginSend(row('p', 'me', 5, 'Mine'), shown);
  assert.deepEqual(drawn([...shown, row('tab1', 'me', 6, 'Other words'), row('tab2', 'me', 7, 'More')], [send]), ['a', 'b', 'tab1', 'tab2', 'p']);
  // The same words twice: one may be this one, the other is not.
  assert.deepEqual(drawn([...shown, row('tab1', 'me', 6, 'Mine'), row('tab2', 'me', 7, 'Mine')], [send]), ['a', 'b', 'p', 'tab2']);
  const files = (id: string, ids: string[]) => ({ ...row(id, 'me', 6, '(attached files)'), file_ids: ids });
  const withFile = beginSend(files('p', ['f1']), shown);
  assert.deepEqual(drawn([...shown, files('tab', ['f2'])], [withFile]), ['a', 'b', 'tab', 'p']);
  assert.deepEqual(drawn([...shown, files('saved', ['f1'])], [withFile]), ['a', 'b', 'p']);
  const documents = (id: string, doc: string) => ({ ...row(id, 'me', 6, '(attached files)'), metadata: { documents: [{ id: doc }] } });
  assert.deepEqual(drawn([...shown, documents('tab', 'd2'), documents('saved', 'd1')], [beginSend(documents('p', 'd1'), shown)]), ['a', 'b', 'tab', 'p']);
});

test('a typed @name that the server writes as a mention is still the same message', () => {
  const send = beginSend(row('p', 'me', 5, '<p>@defty (a+b)? <@u1|Mia Chen></p>'), shown);
  assert.deepEqual(drawn([...shown, row('saved', 'me', 6, '<p><@d|Defty> (a+b)? <@u1|Mia Chen></p>')], [send]), ['a', 'b', 'p']);
  assert.deepEqual(drawn([...shown, row('tab', 'me', 6, '<p><@d|Defty> (a+b)? <@u2|Ann Lee></p>')], [send]), ['a', 'b', 'tab', 'p']);
});

test('tried again after its answer was lost, the message the first try saved is the one drawn, once', () => {
  const first = beginSend(row('p1', 'me', 5), shown);
  const list = [...shown, row('saved', 'me', 6)];
  assert.deepEqual(drawn(list, endSend([first], 'p1')), ['a', 'b', 'saved']);
  const again = beginSend(row('p2', 'me', 9), list, first);
  assert.deepEqual(drawn(list, [again]), ['a', 'b', 'saved']);
  assert.deepEqual(drawn(list, endSend([again], 'p2', 'saved')), ['a', 'b', 'saved']);
  // Without the first try's memory it would be new.
  assert.deepEqual(drawn(list, [beginSend(row('p2', 'me', 9), list)]), ['a', 'b', 'saved', 'p2']);
});
