import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deftyMessageCitation } from '../src/lib/defty-message-source.js';
import { formatRoomContextPackWithSources } from '../src/lib/defty-room-context.js';

const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;

test('a message source is labelled with words, never a raw timestamp', () => {
  const citation = deftyMessageCitation({ id: 'message-1', spaceId: 'space-1', author: 'Kai Moreno',
    createdAt: new Date('2026-11-11T10:00:00.000Z') });
  assert.equal(citation.title, 'Kai Moreno');
  assert.doesNotMatch(citation.title, ISO_TIME);
  assert.equal(citation.created_at, '2026-11-11T10:00:00.000Z');
  assert.equal(citation.url, '/chat?space=space-1&message=message-1');
});

test('message source labels stay renderer-safe when names carry commas', () => {
  const citation = deftyMessageCitation({ id: 'message-3', spaceId: 'space-1', author: 'Okafor, Nadia',
    createdAt: new Date('2026-11-05T10:00:00.000Z') });
  assert.equal(citation.title, 'Okafor Nadia');
  assert.ok(!citation.title.includes(','), citation.title);
  assert.doesNotMatch(citation.title, ISO_TIME);
});

test('room sources are never titled with a raw timestamp', () => {
  const packed = formatRoomContextPackWithSources({
    spaceId: 'room', triggerTime: new Date('2026-11-11T12:00:00Z'), people: [], projects: [], tasks: [],
    messages: [
      { id: 'one', author: 'Kai Moreno', content: 'rc3 is the release build.', createdAt: new Date('2026-11-11T10:00:00Z'), parentId: null, replyCount: 0 },
      { id: 'two', author: 'Jonah Becker', content: 'Load runs pass.', createdAt: new Date('2026-11-11T11:00:00Z'), parentId: null, replyCount: 0 },
    ], thread: [],
  });
  assert.equal(packed.citations.length, 2);
  for (const citation of packed.citations) assert.doesNotMatch(citation.title, ISO_TIME);
  assert.deepEqual(packed.citations.map(citation => citation.created_at), ['2026-11-11T10:00:00.000Z', '2026-11-11T11:00:00.000Z']);
});
