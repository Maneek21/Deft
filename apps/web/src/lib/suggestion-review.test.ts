import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applySuggestionBlocks, blockText, handleApplyOutcome, pointByPoint, rejectSuggestionReview, reviewModel, REVISION_CHANGED_NOTICE, REVISION_REFRESH_FAILED_NOTICE,
  suggestionBannerText, suggestionPreviewModel, suggestionReviewHref,
  type SuggestionReview,
} from './suggestion-review';

// The asker's review of an agent's suggested edit (spec 5.7; plan Task M9):
// tracked changes block by block, from M6's GET /api/documents/:id/suggestions/:sid.

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });

const REVIEW: SuggestionReview = {
  id: 'sug-1',
  status: 'pending',
  asker: { id: 'u-sam', name: 'Sam' },
  revision: 7,
  summary: 'Tighten the retry section',
  created_at: '2026-11-30T10:00:00.000Z',
  expires_at: '2026-12-14T10:00:00.000Z',
  blocks: [
    { block_id: 'b-changed', before: paragraph('b-changed', 'Five attempts or two minutes'), after: paragraph('b-changed', 'Three attempts'), conflict: false },
    { block_id: 'b-added', before: null, after: paragraph('b-added', 'Every failed attempt is logged'), conflict: false },
    { block_id: 'b-removed', before: paragraph('b-removed', 'An old note'), after: null, conflict: true },
    { block_id: 'b-conflict', before: paragraph('b-conflict', 'Retry silently'), after: paragraph('b-conflict', 'Retry, then ask'), conflict: true },
  ],
};

test('reviewModel marks added, removed and changed blocks and carries conflicts', () => {
  assert.deepEqual(reviewModel(REVIEW, new Set(['b-added', 'b-conflict'])), [
    { blockId: 'b-changed', state: 'changed', conflict: false, selected: false },
    { blockId: 'b-added', state: 'added', conflict: false, selected: true },
    { blockId: 'b-removed', state: 'removed', conflict: true, selected: false },
    { blockId: 'b-conflict', state: 'changed', conflict: true, selected: true },
  ]);
  assert.deepEqual(reviewModel({ ...REVIEW, blocks: [] }, new Set(['x'])), [], 'nothing to review');
  // A block id the review doesn't have is never selected, and the order is the review's.
  assert.deepEqual(reviewModel(REVIEW, new Set(['nope'])).map((row) => row.selected), [false, false, false, false]);
});

test('blockText reads a block as plain text: lists line by line, images by their alt, nothing for an empty block', () => {
  assert.equal(blockText(paragraph('p', 'Hello')), 'Hello');
  assert.equal(blockText({ type: 'bulletList', content: [
    { type: 'listItem', content: [paragraph('a', 'One')] },
    { type: 'listItem', content: [paragraph('b', 'Two')] },
  ] }), 'One\nTwo');
  assert.equal(blockText({ type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(blockText({ type: 'image', attrs: { alt: 'Chart' } }), 'Chart');
  assert.equal(blockText(null), '');
  assert.equal(blockText({ type: 'paragraph' }), '');
});

const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('carry-forward 2: applying sends the revision the review was read at; a document that moved on answers "changed" so the review is read again', async () => {
  const sent: Array<{ path: string; body: unknown }> = [];
  const client = (answer: Response | Error) => ({
    post: async (path: string, body?: unknown) => { sent.push({ path, body }); if (answer instanceof Error) throw answer; return answer; },
  });

  const applied = await applySuggestionBlocks(client(respond(200, { status: 'partially_accepted', applied_block_ids: ['b-added'], version_id: 'v1' })),
    { documentId: 'doc 1', review: REVIEW, blockIds: ['b-added'] });
  assert.deepEqual(applied, { kind: 'applied', status: 'partially_accepted', appliedBlockIds: ['b-added'] });
  assert.deepEqual(sent.at(-1), { path: '/api/documents/doc%201/suggestions/sug-1/apply', body: { block_ids: ['b-added'], revision: 7 } });

  await applySuggestionBlocks(client(respond(200, { status: 'accepted', applied_block_ids: [], version_id: 'v2' })),
    { documentId: 'doc-1', review: REVIEW, blockIds: 'all' });
  assert.deepEqual(sent.at(-1)?.body, { block_ids: 'all', revision: 7 }, 'Accept all sends the revision too');

  assert.deepEqual(await applySuggestionBlocks(client(respond(409, { error: 'The document changed since you reviewed this suggestion. Review it again.', code: 'REVISION_CHANGED' })),
    { documentId: 'doc-1', review: REVIEW, blockIds: ['b-added'] }), { kind: 'changed', message: REVISION_CHANGED_NOTICE });
  assert.match(REVISION_CHANGED_NOTICE, /changed since you opened this review/);

  assert.deepEqual(await applySuggestionBlocks(client(respond(409, { error: 'Someone else is applying this', code: 'SUGGESTION_ALREADY_RESOLVING' })),
    { documentId: 'doc-1', review: REVIEW, blockIds: 'all' }), { kind: 'refused', code: 'SUGGESTION_ALREADY_RESOLVING', message: 'Someone else is applying this' });
  assert.deepEqual(await applySuggestionBlocks(client(new Error('offline')), { documentId: 'doc-1', review: REVIEW, blockIds: 'all' }),
    { kind: 'refused', code: null, message: 'Could not reach the server. Check your connection and try again.' });
  assert.deepEqual(await applySuggestionBlocks(client(respond(200, {})), { documentId: 'doc-1', review: REVIEW, blockIds: [] }),
    { kind: 'refused', code: null, message: 'Choose at least one change to accept.' }, 'nothing chosen sends nothing');
  assert.equal(sent.length, 5);
});

test('carry-forward 2: on "changed" the review is read again before the person is told; applied settles; a refusal only says why', async () => {
  const log: string[] = [];
  const then = { reload: async () => { log.push('reload'); return true; }, settled: (m: string) => log.push(`settled: ${m}`), say: (m: string) => log.push(`say: ${m}`) };
  await handleApplyOutcome({ kind: 'changed', message: REVISION_CHANGED_NOTICE }, 4, then);
  assert.deepEqual(log, ['reload', `say: ${REVISION_CHANGED_NOTICE}`]);
  log.length = 0;
  // Fix round 1 (I5): a reload that failed never reads as refreshed; the person is told to try loading it again.
  await handleApplyOutcome({ kind: 'changed', message: REVISION_CHANGED_NOTICE }, 4, { ...then, reload: async () => { log.push('reload'); return false; } });
  assert.deepEqual(log, ['reload', `say: ${REVISION_REFRESH_FAILED_NOTICE}`]);
  assert.doesNotMatch(REVISION_REFRESH_FAILED_NOTICE, /were loaded again/);
  assert.match(REVISION_REFRESH_FAILED_NOTICE, /couldn’t be loaded again|Try again/);
  log.length = 0;
  await handleApplyOutcome({ kind: 'applied', status: 'accepted', appliedBlockIds: ['a', 'b'] }, 2, then);
  await handleApplyOutcome({ kind: 'applied', status: 'partially_accepted', appliedBlockIds: ['a'] }, 4, then);
  await handleApplyOutcome({ kind: 'refused', code: 'BUSY', message: 'Busy, try again.' }, 4, then);
  assert.deepEqual(log, ['settled: Accepted. The changes are in the document.', 'settled: Accepted 1 of 4 changes.', 'say: Busy, try again.']);
});

test('rejecting posts with no body, and the review link opens the document at the suggestion', async () => {
  const sent: Array<{ path: string; body: unknown }> = [];
  const client = { post: async (path: string, body?: unknown) => { sent.push({ path, body }); return respond(200, { status: 'rejected' }); } };
  assert.deepEqual(await rejectSuggestionReview(client, 'doc-1', 'sug/1'), { ok: true });
  assert.deepEqual(sent, [{ path: '/api/documents/doc-1/suggestions/sug%2F1/reject', body: undefined }]);
  assert.equal(suggestionReviewHref('doc 1', 'sug-1'), '/d/doc%201?review=sug-1');
});

test('the banner reads "{agent} has {N} suggested changes for you"', () => {
  assert.equal(suggestionBannerText('Defty', 2), 'Defty has 2 suggested changes for you');
  assert.equal(suggestionBannerText('Defty', 1), 'Defty has 1 suggested change for you');
  assert.equal(suggestionBannerText(null, 3), 'Agents have 3 suggested changes for you', 'more than one agent');
});

test('DOCS-UI U6: suggestionPreviewModel gives the editor the review\'s blocks, the selection and the active change; null unless pending', () => {
  const selected = new Set(['b-changed', 'b-removed']);
  const model = suggestionPreviewModel(REVIEW, selected, 2);
  assert.ok(model);
  assert.equal(model.blocks, REVIEW.blocks, 'the blocks in review order');
  assert.deepEqual([...model.selected], ['b-changed', 'b-removed']);
  assert.equal(model.activeIndex, 2);
  assert.equal(suggestionPreviewModel(REVIEW, selected, null)!.activeIndex, null);
  // No review open, not loaded, refused (the panel then reports none) or no longer pending: nothing is drawn.
  assert.equal(suggestionPreviewModel(null, selected, null), null);
  assert.equal(suggestionPreviewModel(undefined, selected, 1), null);
  for (const status of ['accepted', 'partially_accepted', 'rejected', 'expired', 'cancelled']) {
    assert.equal(suggestionPreviewModel({ ...REVIEW, status }, selected, null), null, status);
  }
});

const listOf = (id: string, items: string[]) => ({ type: 'bulletList', attrs: { id }, content: items.map((text, at) => ({ type: 'listItem', content: [paragraph(`${id}-${at}`, text)] })) });
const LISTED: SuggestionReview = { ...REVIEW, blocks: [
  REVIEW.blocks[0]!,
  { block_id: 'list', before: listOf('list', ['Paper', 'Printer', 'Maps', 'Boxes']), after: listOf('list', ['Paper', 'Printer today', 'Maps twice', 'Boxes', 'Door']), conflict: false },
  REVIEW.blocks[1]!,
] };

test('each changed point of a list is a change of its own; a list that changed since stays one', () => {
  const review = pointByPoint(LISTED);
  assert.deepEqual(review.blocks.map((block) => [block.block_id, blockText(block.before), blockText(block.after)]), [
    ['b-changed', 'Five attempts or two minutes', 'Three attempts'],
    ['list.p0', 'Printer', 'Printer today'], ['list.p1', 'Maps', 'Maps twice'], ['list.p2', '', 'Door'],
    ['b-added', '', 'Every failed attempt is logged'],
  ]);
  assert.deepEqual(reviewModel(review, new Set()).map((row) => row.state), ['changed', 'changed', 'changed', 'added', 'added']);
  const since = { ...LISTED, blocks: LISTED.blocks.map((block) => ({ ...block, conflict: true })) };
  assert.deepEqual(pointByPoint(since).blocks, since.blocks);
});

test('the document draws the list once, with the points that are ticked', () => {
  const review = pointByPoint(LISTED);
  const model = suggestionPreviewModel(review, new Set(['list.p1', 'b-added']), 4)!;
  assert.deepEqual(model.blocks.map((block) => block.block_id), ['b-changed', 'list', 'b-added']);
  assert.deepEqual([...model.selected], ['list', 'b-added']);
  assert.equal(blockText(model.blocks[1]!.after), 'Paper\nPrinter\nMaps twice\nBoxes');
  assert.deepEqual(model.blocks[1]!.changes, ['list.p0', 'list.p1', 'list.p2']);
  assert.equal(model.activeIndex, 2, 'the third point is the list’s marker');
  // None ticked: the whole proposal, not taken.
  const none = suggestionPreviewModel(review, new Set(), null)!;
  assert.deepEqual([none.selected.size, blockText(none.blocks[1]!.after)], [0, 'Paper\nPrinter today\nMaps twice\nBoxes\nDoor']);
});

test('the points accepted are counted as the person chose them', async () => {
  const client = (applied: string[]) => ({ post: async () => respond(200, { status: 'partially_accepted', applied_block_ids: applied, version_id: 'v' }) });
  const review = pointByPoint(LISTED);
  for (const [chosen, applied] of [[['list.p0', 'list.p2'], ['list.p0', 'list.p2']], [['list.p0', 'list.p1', 'list.p2'], ['list']]] as const) {
    const outcome = await applySuggestionBlocks(client([...applied]), { documentId: 'd', review, blockIds: [...chosen] });
    assert.deepEqual(outcome, { kind: 'applied', status: 'partially_accepted', appliedBlockIds: [...chosen] });
  }
});
