import assert from 'node:assert/strict';
import { test } from 'node:test';
import { broadcastMentionOptions } from './mention-suggestions';
import { mentionReachNote, taggedPeopleIn, taggedPersonId } from './mention-reach';

test('@here and @all are offered in a channel and never in a direct message', () => {
  assert.deepEqual(broadcastMentionOptions('', { directMessage: false }), ['here', 'all']);
  assert.deepEqual(broadcastMentionOptions('he', { directMessage: false }), ['here']);
  assert.deepEqual(broadcastMentionOptions('AL', { directMessage: false }), ['all']);
  assert.deepEqual(broadcastMentionOptions('', { directMessage: true }), []);
  assert.deepEqual(broadcastMentionOptions('here', { directMessage: true }), []);
});

test('the note names the person and why they will not be told', () => {
  assert.equal(mentionReachNote({ kind: 'space', id: 's1', label: 'budget-room' }, 'Sam'),
    'Sam isn’t in #budget-room and won’t be notified');
  assert.equal(mentionReachNote({ kind: 'space', id: 's1', label: null }, 'Sam'),
    'Sam isn’t in this conversation and won’t be notified');
  assert.equal(mentionReachNote({ kind: 'document', id: 'd1' }, 'Sam'),
    'Sam can’t open this document and won’t be notified');
});

test('the people tagged in the content are found in both mention forms, never a broadcast or a task', () => {
  const doc = { type: 'doc', content: [
    { type: 'paragraph', content: [
      { type: 'nativeMention', attrs: { kind: 'person', id: 'p-native' } },
      { type: 'text', text: ' and ' },
      { type: 'mention', attrs: { uuid: 'p-legacy', name: 'Lee' } },
      { type: 'mention', attrs: { uuid: 'here', name: 'here' } },
      { type: 'nativeMention', attrs: { kind: 'task', id: 't-1' } },
    ] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [
      { type: 'nativeMention', attrs: { kind: 'person', id: 'p-nested' } },
    ] }] }] },
  ] };
  assert.deepEqual([...taggedPeopleIn(doc)].sort(), ['p-legacy', 'p-native', 'p-nested']);
  assert.equal(taggedPeopleIn({ type: 'doc' }).size, 0);
});

test('one node at a time: a person reference or a chat mention, nothing else', () => {
  assert.equal(taggedPersonId('nativeMention', { kind: 'person', id: 'p1' }), 'p1');
  assert.equal(taggedPersonId('nativeMention', { kind: 'document', id: 'd1' }), null);
  assert.equal(taggedPersonId('mention', { uuid: 'p2', name: 'Lee' }), 'p2');
  assert.equal(taggedPersonId('mention', { uuid: 'all', name: 'all' }), null);
  assert.equal(taggedPersonId('nativeMention', { kind: 'person', id: 'here' }), null);
  assert.equal(taggedPersonId('paragraph', {}), null);
});
