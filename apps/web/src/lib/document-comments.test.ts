import assert from 'node:assert/strict';
import test from 'node:test';
import { getDocumentSchema } from '@deft/doc-schema';
import { commentBodyFromText, commentBodyText, commentByline, commentHighlights, type CommentThread } from './document-comments';

// Comments as the web reads and writes them (S6; S1's routes).

test('a typed comment becomes editor JSON the server accepts, one paragraph per line', () => {
  const body = commentBodyFromText('First line\r\n\r\nThird line\n');
  assert.deepEqual(body, {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First line' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third line' }] },
    ],
  });
  // S1 checks a body node by node against the document schema.
  assert.doesNotThrow(() => getDocumentSchema().nodeFromJSON(body).check());
  assert.equal(commentBodyText(body), 'First line\nThird line');
});

const person = (id: string, name: string) => ({ id, name });

test('a comment is credited to its author, an agent comment to the asker via the agent', () => {
  assert.deepEqual(commentByline({ author: person('maya', 'Maya'), agent: null }), { text: 'Maya', agent: false });
  assert.deepEqual(commentByline({ author: person('maya', 'Maya'), agent: person('defty', 'Defty') }), { text: 'Maya via Defty', agent: true });
  assert.deepEqual(commentByline({ author: person('bot', 'Release bot'), agent: person('bot', 'Release bot') }), { text: 'Release bot', agent: true });
  assert.deepEqual(commentByline({ author: null, agent: null }), { text: 'A collaborator', agent: false });
});

const thread = (over: Partial<CommentThread>): CommentThread => ({
  id: 'c1', block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'text' }, body_json: null, author: null, agent: null, replies: [],
  resolved_at: null, resolved_by: null, orphaned: false, created_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T10:00:00Z', ...over,
});

test('only open threads with a place in the text are highlighted', () => {
  assert.deepEqual(commentHighlights([
    thread({ id: 'open' }),
    thread({ id: 'resolved', resolved_at: '2026-12-04T11:00:00Z' }),
    thread({ id: 'orphaned', orphaned: true }),
    thread({ id: 'whole-block', anchor: { quote: 'no positions' } }),
    thread({ id: 'no-anchor', anchor: null }),
  ]), [{ id: 'open', from: 'AQ==', to: 'Ag==' }]);
});
