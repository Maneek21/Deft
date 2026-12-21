import assert from 'node:assert/strict';
import test from 'node:test';
import { getDocumentSchema } from '@deft/doc-schema';
import {
  commentBodyFromText, commentBodyText, commentByline, commentHighlights, commentsEmptyText, editCommentDraft, pickCommentMention,
  type CommentComposerDraft, type CommentThread,
} from './document-comments';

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

test('6b final review I2: a person picked in the composer is stored as their native mention, where the text names them', () => {
  const text = 'Please ask @Mia Rao to review.\n@Mia Rao, and not @Miagold or @Sam';
  const mia = (from: number) => ({ id: 'u-mia', name: 'Mia Rao', from, to: from + 8 });
  const body = commentBodyFromText(text, [mia(text.indexOf('@')), mia(text.indexOf('\n') + 1)]);
  assert.deepEqual(body, {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Please ask ' }, { type: 'nativeMention', attrs: { kind: 'person', id: 'u-mia' } }, { type: 'text', text: ' to review.' },
      ] },
      { type: 'paragraph', content: [
        { type: 'nativeMention', attrs: { kind: 'person', id: 'u-mia' } }, { type: 'text', text: ', and not @Miagold or @Sam' },
      ] },
    ],
  });
  // The node S1 reads (jsonToText writes it as its [[deft:person:<id>]] token), valid in the document schema.
  assert.doesNotThrow(() => getDocumentSchema().nodeFromJSON(body).check());
  // Typed text that was never picked stays text.
  assert.deepEqual(commentBodyFromText('Ping @Mia Rao'), { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ping @Mia Rao' }] }] });
});

test('a dash between two picked handles keeps both chips, but a longer single name does not', () => {
  const one = { id: 'u-one', name: 'one', from: 0, to: 4 };
  const two = { id: 'u-two', name: 'two', from: 5, to: 9 };
  assert.deepEqual(commentBodyFromText('@one-@two', [one, two]).content[0]?.content, [
    { type: 'nativeMention', attrs: { kind: 'person', id: one.id } },
    { type: 'text', text: '-' },
    { type: 'nativeMention', attrs: { kind: 'person', id: two.id } },
  ]);
  assert.deepEqual(commentBodyFromText('@one-two', [one]), commentBodyFromText('@one-two'));
});

// N1: two visible people share a display name. Each pick stays tied to its own text, not to the name.
const ANN_ONE = { id: 'u-ann-1', name: 'Ann Lee' };
const ANN_TWO = { id: 'u-ann-2', name: 'Ann Lee' };
const EMPTY: CommentComposerDraft = { text: '', mentions: [] };
/** Types `typed` at the end of the draft, then picks `person` for the "@" query it ends with. */
const typeAndPick = (draft: CommentComposerDraft, typed: string, person: { id: string; name: string }) => {
  const edited = editCommentDraft(draft, draft.text + typed);
  const from = edited.text.lastIndexOf('@');
  return pickCommentMention(edited, { from, to: edited.text.length }, person);
};
const mentionIds = (draft: CommentComposerDraft) => commentBodyFromText(draft.text, draft.mentions).content
  .flatMap((paragraph) => paragraph.content ?? []).flatMap((node) => (node.type === 'nativeMention' ? [node.attrs.id] : []));

test('N1: two people of one name each keep their own mention, in the order they appear', () => {
  let draft = typeAndPick(EMPTY, 'cc @An', ANN_ONE);
  draft = typeAndPick(draft, 'and @A', ANN_TWO);
  assert.equal(draft.text, 'cc @Ann Lee and @Ann Lee ');
  assert.deepEqual(mentionIds(draft), ['u-ann-1', 'u-ann-2']);
});

test('N1: deleting the first pick\'s text never hands its mention to the second', () => {
  let draft = typeAndPick(EMPTY, 'cc @An', ANN_ONE);
  draft = typeAndPick(draft, 'and @A', ANN_TWO);
  // The first "@Ann Lee and " deleted: only the second person is left, as themselves.
  // The caret is where the deletion was (3): the two "@Ann Lee" read the same, the caret tells which went.
  draft = editCommentDraft(draft, draft.text.replace('@Ann Lee and ', ''), 3);
  assert.equal(draft.text, 'cc @Ann Lee ');
  assert.deepEqual(mentionIds(draft), ['u-ann-2']);
  // Deleting the second one instead (caret at 12, the end): the first stays the first person.
  let other = typeAndPick(EMPTY, 'cc @An', ANN_ONE);
  other = typeAndPick(other, 'and @A', ANN_TWO);
  other = editCommentDraft(other, 'cc @Ann Lee ', 12);
  assert.deepEqual(mentionIds(other), ['u-ann-1']);
});

test('N1: a pick made earlier in the text than another of the same name is posted where it was made', () => {
  // Ann Two picked at the end first, then Ann One picked at the start.
  let draft = typeAndPick(EMPTY, 'thanks @A', ANN_TWO);
  draft = editCommentDraft(draft, '@An' + draft.text);
  draft = pickCommentMention(draft, { from: 0, to: 3 }, ANN_ONE);
  assert.equal(draft.text, '@Ann Lee thanks @Ann Lee ');
  assert.deepEqual(mentionIds(draft), ['u-ann-1', 'u-ann-2']);
});

test('N1: typing before picks moves them; a letter after a name and back keeps it; an edit inside a name lets it go', () => {
  let draft = typeAndPick(EMPTY, '@A', ANN_ONE);
  draft = typeAndPick(draft, 'and @A', ANN_TWO);
  // Typed before both: both move with the text.
  draft = editCommentDraft(draft, 'Hi ' + draft.text);
  assert.equal(draft.text, 'Hi @Ann Lee and @Ann Lee ');
  assert.deepEqual(mentionIds(draft), ['u-ann-1', 'u-ann-2']);
  // A letter after the first name, then deleted again: the first pick counts again.
  const at = draft.text.indexOf('Lee') + 3;
  const longer = editCommentDraft(draft, draft.text.slice(0, at) + 's' + draft.text.slice(at));
  assert.deepEqual(mentionIds(longer), ['u-ann-2'], 'while "@Ann Lees" is not a mention');
  assert.deepEqual(mentionIds(editCommentDraft(longer, draft.text)), ['u-ann-1', 'u-ann-2']);
  // A letter changed inside the first name: that pick is gone for good, the second keeps its own person.
  const renamed = editCommentDraft(draft, draft.text.replace('Hi @Ann Lee', 'Hi @Ann Lea'));
  assert.deepEqual(mentionIds(renamed), ['u-ann-2']);
  assert.deepEqual(mentionIds(editCommentDraft(renamed, draft.text)), ['u-ann-2'], 'typed back by hand, it is text, not the first person');
});

test('VID-Q1: with every comment resolved, Open (0) says "No open comments", not "No comments yet"', () => {
  assert.equal(commentsEmptyText('open', 2, true), 'No open comments.');
  assert.equal(commentsEmptyText('open', 2, false), 'No open comments.');
  assert.equal(commentsEmptyText('open', 0, true), 'No comments yet. Select text in the document and choose Comment.');
  assert.equal(commentsEmptyText('open', 0, false), 'No comments yet.');
  assert.equal(commentsEmptyText('resolved', 0, true), 'No resolved comments.');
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
