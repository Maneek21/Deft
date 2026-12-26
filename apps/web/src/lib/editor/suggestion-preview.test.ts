import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Editor } from '@tiptap/core';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { documentSchemaExtensions, getDocumentSchema } from '@deft/doc-schema';
import { proposalOrder } from '@deft/doc-schema/proposal-order';
import {
  NEW_PLACED_AT_END, suggestedChangeOf, SuggestionPreview, setSuggestionPreview, suggestionDisplayOrder, suggestionPreviewKey, suggestionPreviewPlan,
  type SuggestionPreviewModel,
} from './suggestion-preview';
import { inDisplayOrder } from '@/lib/suggestion-review';

// An agent's suggested edit shown in place (DOCS-UI U5; design 3.8). The
// preview is decorations only: numbered markers, the old text struck through,
// the proposed text in a widget, and new blocks exactly where accepting the
// ticked changes would put them (proposalOrder, U3). It never writes the
// document and never enters the undo history.

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const heading = (id: string, text: string) => ({ type: 'heading', attrs: { id, level: 2 }, content: [{ type: 'text', text }] });
const docOf = (...blocks: unknown[]) => getDocumentSchema().nodeFromJSON({ type: 'doc', content: blocks } as never);

/** Each top-level block's range, by id. */
function rangeOf(doc: ReturnType<typeof docOf>, id: string): { from: number; to: number } {
  const found: Array<{ from: number; to: number }> = [];
  doc.forEach((node, offset) => { if (node.attrs.id === id) found.push({ from: offset, to: offset + node.nodeSize }); });
  assert.equal(found.length, 1, `block ${id}`);
  return found[0]!;
}

const model = (blocks: SuggestionPreviewModel['blocks'], selected: string[], activeIndex: number | null = null): SuggestionPreviewModel =>
  ({ blocks, selected: new Set(selected), activeIndex });

test('a changed block: the old text in place, a marker before it, the proposal right after it', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'Charlie'));
  const b = rangeOf(doc, 'b');
  const plan = suggestionPreviewPlan(doc, model([{ block_id: 'b', before: paragraph('b', 'Bravo'), after: heading('b', 'Bravo, new'), conflict: false }], ['b']));
  assert.deepEqual(plan.nodes, [{ from: b.from, to: b.to, index: 1, kind: 'old', selected: true, conflict: false }]);
  assert.deepEqual(plan.widgets, [
    { pos: b.from, side: -1, index: 1, kind: 'marker', label: null, text: '', nodeType: null, selected: true, conflict: false },
    { pos: b.to, side: 1, index: 1, kind: 'new', label: null, text: 'Bravo, new', nodeType: 'heading', selected: true, conflict: false },
  ]);
});

test('a removed block: struck through, with the marker "Removed"; one already gone from the document draws nothing', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'));
  const b = rangeOf(doc, 'b');
  const plan = suggestionPreviewPlan(doc, model([
    { block_id: 'b', before: paragraph('b', 'Bravo'), after: null, conflict: false },
    { block_id: 'gone', before: paragraph('gone', 'Gone'), after: null, conflict: false },
  ], ['b', 'gone']));
  assert.deepEqual(plan.nodes, [{ from: b.from, to: b.to, index: 1, kind: 'removed', selected: true, conflict: false }]);
  assert.deepEqual(plan.widgets.map((w) => [w.pos, w.kind, w.label, w.index]), [[b.from, 'marker', 'Removed', 1]]);

  const onlyGone = suggestionPreviewPlan(doc, model([{ block_id: 'gone', before: paragraph('gone', 'Gone'), after: null, conflict: false }], ['gone']));
  assert.deepEqual(onlyGone, { nodes: [], widgets: [] });
});

test('a new block goes at the end of the block before it; a new first block at position 0', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'));
  const a = rangeOf(doc, 'a');
  const after = suggestionPreviewPlan(doc, model([{ block_id: 'n', before: null, after: paragraph('n', 'New one'), conflict: false, previous_block_id: 'a' }], ['n']));
  assert.deepEqual(after.nodes, []);
  assert.deepEqual(after.widgets.map((w) => [w.pos, w.kind, w.label, w.text]), [[a.to, 'marker', 'New', ''], [a.to, 'new', null, 'New one']]);

  const first = suggestionPreviewPlan(doc, model([{ block_id: 'n', before: null, after: paragraph('n', 'Up top'), conflict: false, previous_block_id: null }], ['n']));
  assert.deepEqual(first.widgets.map((w) => [w.pos, w.kind, w.label]), [[0, 'marker', 'New'], [0, 'new', null]]);
});

// P3: insert X after Z, replace A with "A + Z". The review lists X first; the proposed document reads A, Z, X.
const AZX = [
  { block_id: 'X', before: null, after: paragraph('X', 'Ex'), conflict: false, previous_block_id: 'Z' },
  { block_id: 'A', before: paragraph('A', 'Ay'), after: paragraph('A', 'Ay, again'), conflict: false, previous_block_id: null },
  { block_id: 'Z', before: null, after: paragraph('Z', 'Zed'), conflict: false, previous_block_id: 'A' },
];

test('P3: new blocks keep proposed order, A, Z, X, although the review lists X first', () => {
  const doc = docOf(paragraph('A', 'Ay'), paragraph('B', 'Bee'));
  const a = rangeOf(doc, 'A');
  const plan = suggestionPreviewPlan(doc, model(AZX, ['X', 'A', 'Z']));
  const afterA = plan.widgets.filter((w) => w.pos === a.to).map((w) => [w.kind, w.index, w.text, w.label]);
  assert.deepEqual(afterA, [['new', 2, 'Ay, again', null], ['marker', 3, '', 'New'], ['new', 3, 'Zed', null], ['marker', 1, '', 'New'], ['new', 1, 'Ex', null]]);
  assert.deepEqual(plan.widgets.filter((w) => w.pos === a.from).map((w) => [w.kind, w.index]), [['marker', 2]]);
});

test('P3: with only X ticked, X goes at the end ("New · placed at the end"); Z still shows after A, dimmed', () => {
  const doc = docOf(paragraph('A', 'Ay'), paragraph('B', 'Bee'));
  const a = rangeOf(doc, 'A');
  const b = rangeOf(doc, 'B');
  const plan = suggestionPreviewPlan(doc, model(AZX, ['X']));
  assert.equal(NEW_PLACED_AT_END, 'New · placed at the end');
  const x = plan.widgets.filter((w) => w.index === 1);
  assert.deepEqual(x.map((w) => [w.pos, w.kind, w.label, w.selected]), [[b.to, 'marker', 'New · placed at the end', true], [b.to, 'new', null, true]]);
  const z = plan.widgets.filter((w) => w.index === 3);
  assert.deepEqual(z.map((w) => [w.pos, w.kind, w.label, w.selected]), [[a.to, 'marker', 'New', false], [a.to, 'new', null, false]]);
  // A unticked: its old text stays, its proposal is dimmed, and it comes before Z.
  assert.deepEqual(plan.nodes.map((n) => [n.index, n.kind, n.selected]), [[2, 'old', false]]);
  assert.deepEqual(plan.widgets.filter((w) => w.pos === a.to).map((w) => [w.kind, w.index]), [['new', 2], ['marker', 3], ['new', 3]]);
  // The drawing order is the document order.
  assert.deepEqual(plan.widgets.map((w) => w.pos), [...plan.widgets.map((w) => w.pos)].sort((p, q) => p - q));
});

test('review fix round 1: blocks sharing a position keep one proposed order, A, Z, X, whatever is ticked', () => {
  // The document is [A]; only X is ticked. X goes after A (at the end); the unticked Z would go after A, before X.
  const doc = docOf(paragraph('A', 'Ay'));
  const a = rangeOf(doc, 'A');
  const plan = suggestionPreviewPlan(doc, model(AZX, ['X']));
  assert.ok(plan.widgets.every((w) => w.pos === a.from || w.pos === a.to));
  assert.deepEqual(plan.widgets.filter((w) => w.pos === a.to).map((w) => [w.kind, w.index, w.label]),
    [['new', 2, null], ['marker', 3, 'New'], ['new', 3, null], ['marker', 1, 'New · placed at the end'], ['new', 1, null]]);
  // Every selection gives the same relative order at A's end.
  for (const selected of [[], ['A'], ['Z'], ['X', 'Z'], ['A', 'X'], ['A', 'Z'], ['X', 'A', 'Z']]) {
    const order = suggestionPreviewPlan(doc, model(AZX, selected)).widgets.filter((w) => w.pos === a.to && w.kind === 'new').map((w) => w.index);
    assert.deepEqual(order, [2, 3, 1], `ticked: ${selected.join(', ') || 'none'}`);
  }
});

// Review fix round 2: Y (previous B, which has gone) and Z (previous Y) make X's and Y's missing predecessors fall
// back to review order when only X and Y are ticked.
const XYZ = [
  { block_id: 'X', before: null, after: paragraph('X', 'Ex'), conflict: false, previous_block_id: 'Z' },
  { block_id: 'Y', before: null, after: paragraph('Y', 'Why'), conflict: false, previous_block_id: 'B' },
  { block_id: 'Z', before: null, after: paragraph('Z', 'Zed'), conflict: false, previous_block_id: 'Y' },
];

test('review fix round 2: with X and Y ticked over [A] (B gone), the ticked proposals read X, Y as accepting gives', () => {
  const doc = docOf(paragraph('A', 'Ay'));
  const plan = suggestionPreviewPlan(doc, model(XYZ, ['X', 'Y']));
  assert.deepEqual(proposalOrder(['A'], XYZ.map((b) => ({ block_id: b.block_id, removed: false, previous_block_id: b.previous_block_id })), ['X', 'Y']),
    ['A', 'X', 'Y']);
  assert.deepEqual(plan.widgets.filter((w) => w.kind === 'new').map((w) => [w.index, w.selected]), [[1, true], [2, true], [3, false]]);
});

/** The fixtures for the property test: a document's blocks and a review over it. */
const FIXTURES: Array<{ name: string; doc: Array<[string, string]>; blocks: SuggestionPreviewModel['blocks'] }> = [
  { name: 'A/Z/X over [A, B]', doc: [['A', 'Ay'], ['B', 'Bee']], blocks: AZX },
  { name: 'A/Z/X over [A]', doc: [['A', 'Ay']], blocks: AZX },
  { name: 'X/Y/Z over [A], B gone', doc: [['A', 'Ay']], blocks: XYZ },
  { name: 'changed b, new n after c', doc: [['a', 'Alpha'], ['b', 'Bravo'], ['c', 'Charlie']], blocks: [
    { block_id: 'b', before: paragraph('b', 'Bravo'), after: paragraph('b', 'Bravo!'), conflict: false },
    { block_id: 'n', before: null, after: paragraph('n', 'New'), conflict: false, previous_block_id: 'c' },
  ] },
  { name: 'removals, a chain, and blocks gone since', doc: [['a', 'Alpha'], ['r', 'Romeo'], ['c', 'Charlie']], blocks: [
    { block_id: 'm', before: null, after: paragraph('m', 'Mike'), conflict: false, previous_block_id: 'n' },
    { block_id: 'r', before: paragraph('r', 'Romeo'), after: null, conflict: false, previous_block_id: null },
    { block_id: 'n', before: null, after: paragraph('n', 'November'), conflict: false, previous_block_id: 'a' },
    { block_id: 'g', before: paragraph('g', 'Golf'), after: null, conflict: false, previous_block_id: null },
    { block_id: 'h', before: paragraph('h', 'Hotel'), after: paragraph('h', 'Hotel!'), conflict: true, previous_block_id: 'c' },
  ] },
  { name: 'a new first block, a removal', doc: [['a', 'Alpha'], ['b', 'Bravo']], blocks: [
    { block_id: 'b', before: paragraph('b', 'Bravo'), after: null, conflict: false, previous_block_id: null },
    { block_id: 'f', before: null, after: paragraph('f', 'First'), conflict: false, previous_block_id: null },
    { block_id: 'q', before: null, after: paragraph('q', 'Quebec'), conflict: false, previous_block_id: 'f' },
  ] },
];

test('review fix round 2, property: for every fixture and every set of ticked changes, the ticked proposals are drawn in accept order and each unticked one once', () => {
  for (const fixture of FIXTURES) {
    const doc = docOf(...fixture.doc.map(([id, text]) => paragraph(id, text)));
    const docIds = fixture.doc.map(([id]) => id);
    const ids = fixture.blocks.map((b) => b.block_id);
    const changes = fixture.blocks.map((b) => ({ block_id: b.block_id, removed: b.after === null, previous_block_id: b.previous_block_id ?? null }));
    const placed = fixture.blocks.filter((b) => b.after !== null && !docIds.includes(b.block_id)).map((b) => b.block_id);
    for (let mask = 0; mask < 2 ** ids.length; mask += 1) {
      const ticked = ids.filter((_, i) => mask & (1 << i));
      const what = `${fixture.name}, ticked: ${ticked.join(', ') || 'none'}`;
      const plan = suggestionPreviewPlan(doc, model(fixture.blocks, ticked));
      // Drawing order is document order.
      assert.deepEqual(plan.widgets.map((w) => w.pos), [...plan.widgets.map((w) => w.pos)].sort((p, q) => p - q), what);
      const drawnNew = plan.widgets.filter((w) => w.kind === 'new').map((w) => ids[w.index - 1]!);
      // (a) The ticked proposals of placed blocks, in drawing order, are exactly where accepting puts them.
      const expected = proposalOrder(docIds, changes, ticked).filter((id) => !docIds.includes(id));
      assert.deepEqual(drawnNew.filter((id) => ticked.includes(id) && placed.includes(id)), expected, `${what}: accept order`);
      // (b) Every unticked placed block is drawn once: one marker, one proposal.
      for (const id of placed.filter((p) => !ticked.includes(p))) {
        const index = ids.indexOf(id) + 1;
        assert.equal(plan.widgets.filter((w) => w.index === index && w.kind === 'new').length, 1, `${what}: ${id}'s proposal`);
        assert.equal(plan.widgets.filter((w) => w.index === index && w.kind === 'marker').length, 1, `${what}: ${id}'s marker`);
      }
    }
  }
});

test('an unticked change: selected false on its node and its widgets', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'));
  const plan = suggestionPreviewPlan(doc, model([{ block_id: 'b', before: paragraph('b', 'Bravo'), after: paragraph('b', 'Bravo!'), conflict: false }], []));
  assert.deepEqual(plan.nodes.map((n) => n.selected), [false]);
  assert.deepEqual(plan.widgets.map((w) => w.selected), [false, false]);
});

test('a block changed since the suggestion: its marker says so', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'));
  const plan = suggestionPreviewPlan(doc, model([{ block_id: 'b', before: paragraph('b', 'Bravo'), after: paragraph('b', 'Bravo!'), conflict: true }], ['b']));
  assert.deepEqual(plan.nodes.map((n) => n.conflict), [true]);
  assert.equal(plan.widgets.find((w) => w.kind === 'marker')!.label, 'Changed since the suggestion');
  assert.ok(plan.widgets.every((w) => w.conflict));
});

test('no review: nothing drawn', () => {
  const doc = docOf(paragraph('a', 'Alpha'));
  assert.deepEqual(suggestionPreviewPlan(doc, null), { nodes: [], widgets: [] });
  assert.deepEqual(suggestionPreviewPlan(doc, model([], [])), { nodes: [], widgets: [] });
});

test('the extension draws decorations by meta only: no document change, out of the undo history, recomputed on edits', () => {
  const content = { type: 'doc', content: [paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'Charlie')] };
  const editor = new Editor({ element: null, content: content as never, extensions: [...documentSchemaExtensions(), SuggestionPreview] });
  // TipTap adds the plugins when an editor mounts (no DOM here): this stands in for the mounted editor's view.
  let live = EditorState.create({ schema: editor.schema, doc: editor.state.doc, plugins: editor.extensionManager.plugins });
  const seen: Transaction[] = [];
  const mounted = {
    schema: editor.schema, storage: editor.storage,
    get state() { return live; },
    view: { dispatch: (tr: Transaction) => { seen.push(tr); live = live.apply(tr); } },
  } as unknown as Editor;
  const preview = model([
    { block_id: 'b', before: paragraph('b', 'Bravo'), after: paragraph('b', 'Bravo!'), conflict: false },
    { block_id: 'n', before: null, after: paragraph('n', 'New'), conflict: false, previous_block_id: 'c' },
  ], ['b', 'n'], 1);
  try {
    const before = live.doc.toJSON();
    setSuggestionPreview(mounted, preview);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.docChanged, false);
    assert.equal(seen[0]!.steps.length, 0);
    assert.equal(seen[0]!.getMeta('addToHistory'), false);
    assert.deepEqual(live.doc.toJSON(), before, 'the document is unchanged');
    const drawn = suggestionPreviewKey.getState(live)!.decorations.find();
    assert.equal(drawn.length, 1 + 2 + 2, 'b\'s node, marker and proposal; n\'s marker and proposal');
    const node = drawn.find((d) => (d as unknown as { type: { attrs?: Record<string, string> } }).type.attrs?.class);
    assert.equal((node as unknown as { type: { attrs: Record<string, string> } }).type.attrs.class, 'deft-sg-old');
    assert.equal((node as unknown as { type: { attrs: Record<string, string> } }).type.attrs['data-suggestion-index'], '1');

    // A local edit before b: the decorations follow the blocks.
    const typed = live.apply(live.tr.insertText('Q', 1));
    const b = rangeOf(typed.doc as never, 'b');
    const nodes = suggestionPreviewKey.getState(typed)!.decorations.find().filter((d) => d.to - d.from > 0);
    assert.deepEqual(nodes.map((d) => [d.from, d.to]), [[b.from, b.to]]);

    // The same model again: no transaction.
    setSuggestionPreview(mounted, preview);
    assert.equal(seen.length, 1);
    // Closing the review draws nothing; still no step.
    setSuggestionPreview(mounted, null);
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.docChanged, false);
    assert.equal(suggestionPreviewKey.getState(live)!.decorations.find().length, 0);
    assert.deepEqual(live.doc.toJSON(), before);
    // No review stays no review: not even a transaction.
    setSuggestionPreview(mounted, null);
    assert.equal(seen.length, 2);

    // Before the editor mounts there are no plugins yet: the model is kept, no transaction is sent, and the plugin
    // starts from it when the editor mounts (TipTap reconfigures the state with the plugins).
    const unmountedSeen: Transaction[] = [];
    editor.on('transaction', ({ transaction }) => { unmountedSeen.push(transaction); });
    setSuggestionPreview(editor, preview);
    assert.equal(unmountedSeen.length, 0);
    const onMount = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
    assert.equal(suggestionPreviewKey.getState(onMount)!.decorations.find().length, 5);
  } finally {
    editor.destroy();
  }
  // A destroyed editor is left alone.
  assert.doesNotThrow(() => setSuggestionPreview(editor, null));
  assert.doesNotThrow(() => setSuggestionPreview(null, null));
});

/** A DOM for drawing widgets: happy-dom, which @deft/doc-schema already depends on (as agent-highlights.test.ts does). */
function withDom<T>(run: () => T): T {
  const docSchema = createRequire(fileURLToPath(new URL('../../../../../packages/doc-schema/package.json', import.meta.url)));
  const { Window } = docSchema('happy-dom') as { Window: new () => { document: Document; close(): void } };
  const window = new Window();
  const previous = (globalThis as { document?: Document }).document;
  (globalThis as { document?: Document }).document = window.document;
  try {
    return run();
  } finally {
    (globalThis as { document?: Document }).document = previous;
    window.close();
  }
}

// DOCS-UI polish2 P1 (visual review: the numbers read 1, 3, 2 top to bottom). The numbers shown follow the document:
// suggestionDisplayOrder lists the changes' ids where each is drawn (as if every change were ticked, so unticking one
// never renumbers the rest; a removed block already gone from the document goes last). The review's own order stays
// for everything else: `index`, data-suggestion-index, activation, and what Accept sends.
test('polish2 P1: the changes are numbered by document position; the review order stays the identity', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'Charlie'));
  const blocks: SuggestionPreviewModel['blocks'] = [
    { block_id: 'c', before: paragraph('c', 'Charlie'), after: paragraph('c', 'Charlie!'), conflict: false, previous_block_id: 'b' },
    { block_id: 'n', before: null, after: paragraph('n', 'November'), conflict: false, previous_block_id: 'a' },
    { block_id: 'a', before: paragraph('a', 'Alpha'), after: paragraph('a', 'Alpha!'), conflict: false, previous_block_id: null },
    { block_id: 'gone', before: paragraph('gone', 'Gone'), after: null, conflict: false, previous_block_id: null },
  ];
  assert.deepEqual(suggestionDisplayOrder(doc, model(blocks, ['c', 'n', 'a', 'gone'])), ['a', 'n', 'c', 'gone']);
  assert.deepEqual(suggestionDisplayOrder(doc, model(blocks, ['c'])), ['a', 'n', 'c', 'gone'], 'unticking never renumbers');
  assert.deepEqual(suggestionDisplayOrder(doc, null), []);
  // The panel's rows in that order; with no order (no live editor), the review's.
  assert.deepEqual(inDisplayOrder(blocks, ['a', 'n', 'c', 'gone']).map((b) => b.block_id), ['a', 'n', 'c', 'gone']);
  assert.deepEqual(inDisplayOrder(blocks, null).map((b) => b.block_id), ['c', 'n', 'a', 'gone']);
  assert.deepEqual(inDisplayOrder(blocks, ['a']).map((b) => b.block_id), ['a', 'c', 'n', 'gone'], 'ids it doesn\'t list keep the review order, after');

  // The markers drawn read 1, 2, 3 top to bottom; each keeps its review index as data-suggestion-index.
  const content = { type: 'doc', content: [paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'Charlie')] };
  const editor = new Editor({ element: null, content: content as never, extensions: [...documentSchemaExtensions(), SuggestionPreview] });
  let live = EditorState.create({ schema: editor.schema, doc: editor.state.doc, plugins: editor.extensionManager.plugins });
  const mounted = {
    schema: editor.schema, storage: editor.storage,
    get state() { return live; },
    view: { dispatch: (tr: Transaction) => { live = live.apply(tr); } },
  } as unknown as Editor;
  try {
    setSuggestionPreview(mounted, model(blocks, ['c', 'n', 'a', 'gone']));
    type Drawn = { from: number; type: { toDOM?: () => HTMLElement; spec?: { side?: number } } };
    const widgets = (suggestionPreviewKey.getState(live)!.decorations.find() as unknown as Drawn[])
      .filter((d) => typeof d.type.toDOM === 'function')
      .sort((p, q) => p.from - q.from || (p.type.spec?.side ?? 0) - (q.type.spec?.side ?? 0));
    const markers = withDom(() => widgets.map((d) => d.type.toDOM!()).filter((el) => el.classList.contains('deft-sg-marker'))
      .map((el) => [el.getAttribute('data-suggestion-index'), el.querySelector('.deft-sg-n')!.textContent, el.querySelector('.sr-only')!.textContent]));
    assert.deepEqual(markers, [['3', '1', 'Suggested change 1 of 4'], ['2', '2', 'Suggested change 2 of 4'], ['1', '3', 'Suggested change 3 of 4']]);
  } finally {
    editor.destroy();
  }
});
test('the points of a list are numbered where the list stands, in its own order', () => {
  const doc = docOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'Charlie'));
  const changed = (id: string, changes?: string[]) => ({ block_id: id, before: paragraph(id, 'x'), after: paragraph(id, 'y'), conflict: false, ...(changes ? { changes } : {}) });
  // The review lists c first; b holds two changes.
  assert.deepEqual(suggestionDisplayOrder(doc, model([changed('c'), changed('b', ['b.p0', 'b.p1']), changed('a')], [])), ['a', 'b.p0', 'b.p1', 'c']);
  assert.equal(suggestedChangeOf(2, 4, 3), 'Suggested changes 2 to 3 of 4');
  assert.equal(suggestedChangeOf(4, 4), 'Suggested change 4 of 4');
});
