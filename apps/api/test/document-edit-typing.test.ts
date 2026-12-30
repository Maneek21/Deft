import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import {
  absolutePositionToRelativePosition, initProseMirrorDoc, relativePositionToAbsolutePosition,
} from '@tiptap/y-tiptap';
import {
  BLOCK_ID_TYPES, DOCUMENT_FRAGMENT, ensureBlockIds, getDocumentSchema, jsonToMarkdown, jsonToText, jsonToYDoc,
  markdownToJson, markdownToJsonForImport, yDocToJson,
} from '@deft/doc-schema';
import { deriveContent, derivedIsBehind, EMPTY_DOCUMENT_BLOCK_ID } from '../src/collab/persistence.js';
import { applyOpsToJson, applyProposalToJson, applyToFragment } from '../src/lib/document-edit.js';
import { updateBlock } from '../src/lib/document-edit-text.js';

function documentWith(markdown: string) {
  const json = markdownToJson(markdown);
  const block = json.content![0]!;
  block.attrs = { ...block.attrs, id: 'intro' };
  return jsonToYDoc(json);
}

function replace(doc: Y.Doc, markdown: string, suggestion = false) {
  const current = yDocToJson(doc);
  const preview = applyOpsToJson(current, [{ op: 'replace', block_id: 'intro', markdown }]);
  const next = suggestion ? applyProposalToJson(current, preview.json, ['intro']) : preview;
  applyToFragment(doc, next.json, next.changedBlockIds);
}

const fragment = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FRAGMENT);
const text = (doc: Y.Doc) => jsonToText(yDocToJson(doc));

/** Both changes start at the same version. Each side receives only the other's update. */
function cross(before: string, after: string, at: number, letters: string, expected: string) {
  const agent = documentWith(before);
  const person = new Y.Doc();
  try {
    Y.applyUpdate(person, Y.encodeStateAsUpdate(agent));
    const base = Y.encodeStateVector(agent);
    const paragraph = fragment(person).get(0) as Y.XmlElement;
    const run = paragraph.get(0) as Y.XmlText;
    run.insert(at, letters);
    replace(agent, after);
    const typing = Y.encodeStateAsUpdate(person, base);
    const edit = Y.encodeStateAsUpdate(agent, base);
    Y.applyUpdate(agent, typing);
    Y.applyUpdate(person, edit);
    assert.equal(text(person), text(agent), 'the two sides converge');
    assert.equal(text(agent), expected);
    assert.ok(fragment(person).get(0) === paragraph && paragraph.toArray().includes(run), 'the live text stays attached');
  } finally {
    person.destroy();
    agent.destroy();
  }
}

test('a partial suggestion skips the empty placeholder, but a real paragraph with its id occupies a position', () => {
  const doc = new Y.Doc();
  try {
    const current = deriveContent(doc).json;
    const proposal = applyOpsToJson(current, [{ op: 'replace', block_id: EMPTY_DOCUMENT_BLOCK_ID, markdown: 'First\n\nSecond' }]);
    const part = applyProposalToJson(current, proposal.json, [proposal.changedBlockIds[1]!]);
    applyToFragment(doc, part.json, part.changedBlockIds);
    assert.equal(fragment(doc).length, 1);
    assert.equal(text(doc), 'Second');

    applyToFragment(doc, proposal.json, proposal.changedBlockIds);
    const insert = applyOpsToJson(deriveContent(doc).json, [{ op: 'insert_after', block_id: EMPTY_DOCUMENT_BLOCK_ID, markdown: 'Middle' }]);
    applyToFragment(doc, insert.json, insert.changedBlockIds);
    assert.deepEqual(fragment(doc).toArray().map((block) => (block as Y.XmlElement).get(0)!.toString()), ['First', 'Middle', 'Second']);
  } finally {
    doc.destroy();
  }
});

test('typing reaches the edited paragraph even when the agent changes both ends', () => {
  cross('The call is on Thursday.', 'Our call is on Friday.', 8, ' with Ada', 'Our call with Ada is on Friday.');
  cross('Old', 'New Old', 3, ' Yes.', 'New Old Yes.');
});

test('small changes within a word keep the letters and whole emoji between them', () => {
  cross('report', 'reports', 3, 'XYZ', 'repXYZorts');
  cross('Thursday,', 'Thursday.', 5, 'XYZ', 'ThursXYZday.');
  cross('abcd😀middle😃wxyz', 'abcd🦊middle🐈wxyz', 9, 'XYZ', 'abcd🦊midXYZdle🐈wxyz');
});

test('typing follows the text after an agent inserts a mention or a hard break', () => {
  cross('Read the note.', '[[deft:person:user_42]] Read the note.', 9, 'XYZ', '[[deft:person:user_42]] Read the XYZnote.');
  cross('Read the note.', 'Read  \nthe note.', 9, 'XYZ', 'Read\nthe XYZnote.');
});

test('a nested paragraph keeps its id, and a change of block type keeps the outer id', () => {
  const doc = documentWith('> First words here');
  try {
    const quote = fragment(doc).get(0) as Y.XmlElement;
    const inner = quote.get(0) as Y.XmlElement;
    inner.setAttribute('id', 'inside');
    replace(doc, '> Other words now');
    assert.equal(text(doc), 'Other words now');
    assert.ok(quote.get(0) === inner);
    assert.equal(inner.getAttribute('id'), 'inside');
    replace(doc, '## Title');
    const heading = fragment(doc).get(0) as Y.XmlElement;
    assert.equal(heading.nodeName, 'heading');
    assert.equal(heading.getAttribute('id'), 'intro');
    replace(doc, '### Title');
    assert.ok(fragment(doc).get(0) === heading);
    assert.equal(heading.getAttribute('level'), 3);
  } finally {
    doc.destroy();
  }
});

test('a long paragraph with two small changes still keeps typing in the middle', () => {
  const side = 'word '.repeat(300);
  const tail = side.repeat(3);
  cross('old ' + side + 'end', 'new ' + side + 'tail', 102, 'XYZ',
    'new ' + side.slice(0, 98) + 'XYZ' + side.slice(98) + 'tail');
  cross('old ' + side + 'here ' + tail + 'end', 'new one two three ' + side + 'here ' + tail + 'tail',
    4 + side.length + 2, 'XYZ', 'new one two three ' + side + 'heXYZre ' + tail + 'tail');
});

test('a new list item leaves the following paragraph and its id in place', () => {
  const doc = documentWith('- First\n- Last');
  try {
    const list = fragment(doc).get(0) as Y.XmlElement;
    const item = list.get(1) as Y.XmlElement;
    const paragraph = item.get(0) as Y.XmlElement;
    paragraph.setAttribute('id', 'last');
    replace(doc, '- First\n- New\n- Last');
    assert.ok(list.get(2) === item && item.get(0) === paragraph);
    assert.equal(paragraph.getAttribute('id'), 'last');
  } finally {
    doc.destroy();
  }
});

test('an accepted suggestion leaves a comment on its words while changing marks, a link and surrounding text', () => {
  const doc = documentWith('First **keep this** [link](https://example.org) last');
  try {
    const root = fragment(doc);
    const { mapping } = initProseMirrorDoc(root, getDocumentSchema());
    const anchor = [7, 16].map((pos) => absolutePositionToRelativePosition(pos, root, mapping));
    const next = 'Updated *keep this* [link](https://example.com) today';
    let updates = 0;
    doc.on('update', () => updates++);
    replace(doc, next, true);
    assert.equal(updates, 1, 'one edit arrives as one update');
    replace(doc, next, true);
    assert.equal(updates, 1, 'reapplying identical text and marks writes nothing');
    const now = initProseMirrorDoc(root, getDocumentSchema());
    const [from, to] = anchor.map((pos) => relativePositionToAbsolutePosition(doc, root, pos, now.mapping));
    assert.ok(from != null && to != null, 'the comment still resolves');
    assert.equal(now.doc.textBetween(from, to), 'keep this');
    const expected = documentWith(next);
    assert.deepEqual(yDocToJson(doc), yDocToJson(expected));
    expected.destroy();
  } finally {
    doc.destroy();
  }
});

test('mentions and hard breaks keep their place, and adding one before a run keeps that run live', () => {
  const before = 'Check **these** words  \nAsk [[deft:person:user_42]] first';
  const doc = documentWith(before);
  try {
    const block = fragment(doc).get(0) as Y.XmlElement;
    const first = block.get(0);
    assert.equal((block.get(1) as Y.XmlElement).nodeName, 'hardBreak');
    assert.equal((block.get(3) as Y.XmlElement).nodeName, 'nativeMention');
    const next = '[[deft:person:user_9]] Check *these* words  \nAsk [[deft:person:user_42]] later';
    replace(doc, next);
    const expected = documentWith(next);
    assert.deepEqual(yDocToJson(doc), yDocToJson(expected));
    expected.destroy();
    assert.ok(block.get(1) === first);
    replace(doc, before);
    assert.ok(block.get(0) === first);
    assert.equal(block.getAttribute('id'), 'intro');
  } finally {
    doc.destroy();
  }
});

test('seeded edits and typing keep every letter where it was typed on both sides', () => {
  let seed = 8913;
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i < 64; i++) {
    const word = () => Array.from({ length: 3 + pick(8) }, () => 'abcdef'[pick(6)]).join('');
    const middle = Array.from({ length: 1 + pick(8) }, word).join(' ');
    const oldLeft = word() + ' ';
    const newLeft = word() + ' ';
    const at = 1 + pick(middle.length - 1);
    const letters = 'XYZ' + i;
    const right = ' ' + word();
    cross(oldLeft + middle + ' ' + word(), newLeft + middle + right, oldLeft.length + at, letters,
      newLeft + middle.slice(0, at) + letters + middle.slice(at) + right);
  }
});

type Block = Parameters<typeof jsonToYDoc>[0];

function nestedDocument(type: string, lines: string[], ids = false): Block {
  const content = lines.map((line, i) => ({
    type: 'paragraph', attrs: ids ? { id: 'p' + i } : {}, content: [{ type: 'text', text: line }],
  }));
  let outer: Block = { type, content };
  if (type === 'detailsContent') outer = { type: 'details', content: [{ type: 'detailsSummary' }, outer] };
  if (type === 'listItem') outer = { type: 'bulletList', content: [outer] };
  if (type === 'tableCell') outer = { type: 'table', content: [{ type: 'tableRow', content: [outer] }] };
  return { type: 'doc', content: [{ ...outer, attrs: { id: 'intro' } }] };
}

function paragraphs(doc: Y.Doc) {
  let node = fragment(doc).get(0) as Y.XmlElement;
  if (node.nodeName === 'details') node = node.get(1) as Y.XmlElement;
  if (node.nodeName === 'table') node = (node.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  if (node.nodeName === 'bulletList') node = node.get(0) as Y.XmlElement;
  return node.toArray() as Y.XmlElement[];
}

for (const type of ['blockquote', 'callout', 'detailsContent', 'tableCell', 'listItem']) {
  const first = 'First note';
  const second = 'Second note';
  for (const [operation, lines] of [
    ['remove first', [second]],
    ['prepend', ['New line', first, second]],
    ['remove first and append', [second, 'New line']],
  ] as const) {
    test(type + ' keeps paragraphs, ids, anchors and typing on ' + operation, () => {
      const agent = jsonToYDoc(nestedDocument(type, [first, second], true));
      const person = new Y.Doc();
      try {
        Y.applyUpdate(person, Y.encodeStateAsUpdate(agent));
        const base = Y.encodeStateVector(agent);
        const before = paragraphs(agent);
        const kept = lines[0] === 'New line' ? 0 : 1;
        const run = before[kept]!.get(0) as Y.XmlText;
        const start = run.length - 'note'.length;
        const anchors = [start, run.length].map((at) => Y.createRelativePositionFromTypeIndex(run, at, -1));
        (paragraphs(person)[kept]!.get(0) as Y.XmlText).insert(start + 2, 'XYZ');
        applyToFragment(agent, nestedDocument(type, [...lines]), ['intro']);
        const after = paragraphs(agent);
        lines.forEach((line, index) => {
          const original = [first, second].indexOf(line);
          if (original === -1) return;
          assert.ok(after[index] === before[original], line + ' stays attached');
          assert.equal(after[index]!.getAttribute('id'), 'p' + original);
        });
        const range = anchors.map((a) => Y.createAbsolutePositionFromRelativePosition(a, agent));
        assert.ok(range.every((pos) => pos?.type === run));
        assert.equal(run.toString().slice(range[0]!.index, range[1]!.index), 'note');
        Y.applyUpdate(person, Y.encodeStateAsUpdate(agent, base));
        Y.applyUpdate(agent, Y.encodeStateAsUpdate(person, base));
        assert.deepEqual(yDocToJson(agent), yDocToJson(person));
        assert.deepEqual(paragraphs(agent).map((p) => p.get(0)!.toString()),
          lines.map((line) => line === [first, second][kept] ? line.replace('note', 'noXYZte') : line));
      } finally {
        person.destroy();
        agent.destroy();
      }
    });
  }
}

for (const [oldWords, newWords] of [
  ['budget', 'updated'], ['discount', 'surcharge'], ['budget report', 'hiring forecast'], ['draft report', 'final summary'],
] as const) {
  test('a comment and selection on ' + oldWords + ' collapse behind ' + newWords, () => {
    const prefix = 'Send the ';
    const doc = documentWith(prefix + oldWords + ' today.');
    try {
      const root = fragment(doc);
      const { mapping } = initProseMirrorDoc(root, getDocumentSchema());
      const start = 1 + prefix.length;
      const range = [start, start + oldWords.length].map((p) => absolutePositionToRelativePosition(p, root, mapping));
      replace(doc, prefix + newWords + ' today.');
      const now = initProseMirrorDoc(root, getDocumentSchema());
      const [from, to] = range.map((p) => relativePositionToAbsolutePosition(doc, root, p, now.mapping));
      assert.ok(from != null && to != null);
      assert.equal(from, to, 'there are no words left to highlight');
      assert.equal(from, start + newWords.length, 'the selection is a cursor after the replacement');
      const run = (root.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      run.insert(from - 1, '#');
      assert.equal(text(doc), prefix + newWords + '# today.');
    } finally {
      doc.destroy();
    }
  });
}

test('Markdown edits and imported pages pass validation for every supported block type', () => {
  const page = [
    '# Plan', 'Ask **Ada** and [[deft:person:user_42]]', '- Item', '1. Step', '- [x] Ready', '> Quote',
    '```ts\nconst day = 1;\n```', '| Owner | Day |\n| --- | --- |\n| Ada | Friday |',
    '<div data-callout><p>Important</p></div>', jsonToMarkdown(nestedDocument('detailsContent', ['Hidden'])),
    '![Chart](deft-file:file_123)', '<div data-task-view></div>', '---', '<div data-table-of-contents></div>',
  ].join('\n\n');
  const edit = applyOpsToJson({ type: 'doc', content: [] }, [{ op: 'append', markdown: page }]);
  assert.deepEqual(new Set(edit.json.content!.map((node) => node.type)), new Set(BLOCK_ID_TYPES));
  for (const json of [edit.json, markdownToJsonForImport(page).json]) {
    const doc = new Y.Doc();
    try {
      const next = ensureBlockIds(json);
      const ids = next.content!.map((node) => String(node.attrs!.id));
      // Check both construction and reconciliation of existing elements.
      applyToFragment(doc, next, ids);
      applyToFragment(doc, next, ids);
      const saved = yDocToJson(doc);
      getDocumentSchema().nodeFromJSON(saved).check();
      assert.deepEqual(saved.content!.map((node) => node.type), next.content!.map((node) => node.type));
      assert.equal(jsonToText(saved), jsonToText(next));
    } finally {
      doc.destroy();
    }
  }
});

test('invalid content neither changes the live document nor sends updates, even in the last block', () => {
  const paragraphWith = (child: Block) => ({ type: 'paragraph', content: [{ type: 'text', text: 'Changed' }, child] });
  for (const invalid of [
    paragraphWith({ type: 'text', text: 'Edited', marks: [{ type: 'unknownMark' }] }),
    paragraphWith({ type: 'unknownInline' }),
    paragraphWith({ type: 'text', text: '' }),
    paragraphWith({ type: 'paragraph' }),
    { type: 'table', content: [{ type: 'paragraph' }] },
    { type: 'blockquote', content: [] },
    { type: 'codeBlock', content: [{ type: 'text', text: 'code', marks: [{ type: 'bold' }] }] },
  ]) {
    const doc = documentWith('Original');
    try {
      const original = Y.encodeStateAsUpdate(doc);
      let updates = 0;
      doc.on('update', () => updates++);
      const block = { ...invalid, attrs: { id: 'intro' } };
      const first = { type: 'paragraph', attrs: { id: 'first' }, content: [{ type: 'text', text: 'Inserted' }] };
      const live = fragment(doc).get(0) as Y.XmlElement;
      if (live.nodeName === block.type) {
        assert.throws(() => updateBlock(doc, live, block, { cells: 1_000_000 }), RangeError);
        assert.equal(updates, 0);
      }
      assert.throws(() => applyToFragment(doc, { type: 'doc', content: [first, block] }, ['first', 'intro']), RangeError);
      assert.equal(updates, 0);
      assert.deepEqual(Y.encodeStateAsUpdate(doc), original);
      assert.equal(text(doc), 'Original');
    } finally {
      doc.destroy();
    }
  }
});

test('a nested id reserved for another paragraph stays on its explicit owner', () => {
  for (const mode of ['update block', 'same container', 'different container']) {
    const doc = jsonToYDoc(nestedDocument('blockquote', ['Keep'], true));
    try {
      const next = nestedDocument('blockquote', ['Keep']);
      const owner = { type: 'paragraph', attrs: { id: 'p0' }, content: [{ type: 'text', text: 'Owner' }] };
      const first = next.content![0]!;
      if (mode === 'different container') {
        next.content!.push({ type: 'callout', attrs: { id: 'other' }, content: [owner] });
      } else {
        first.content!.push(owner);
      }
      if (mode === 'update block') updateBlock(doc, fragment(doc).get(0) as Y.XmlElement, first, { cells: 1_000_000 });
      else applyToFragment(doc, next, next.content!.map((node) => String(node.attrs!.id)));

      const children = () => yDocToJson(doc).content!.flatMap((block) => block.content!);
      assert.notEqual(children()[0]!.attrs?.id, 'p0', mode);
      assert.equal(children()[1]!.attrs?.id, 'p0', mode);
      deriveContent(doc);
      assert.equal(children()[1]!.attrs?.id, 'p0', mode);
      assert.equal(first.content![0]!.attrs?.id, undefined, 'the proposal stays unchanged');
    } finally {
      doc.destroy();
    }
  }
});

test('an edited paragraph follows a new sibling when the next paragraph is unchanged', () => {
  const doc = jsonToYDoc(nestedDocument('blockquote', ['Keep this line', 'Second line'], true));
  try {
    const [first, second] = paragraphs(doc);
    const cursor = Y.createRelativePositionFromTypeIndex(first!.get(0) as Y.XmlText, 5, -1);
    applyToFragment(doc, nestedDocument('blockquote', ['Brand new alert', 'Keep this note', 'Second line']), ['intro']);
    const after = paragraphs(doc);
    assert.ok(after[1] === first && after[2] === second);
    const position = Y.createAbsolutePositionFromRelativePosition(cursor, doc);
    assert.ok(position && position.type === first!.get(0));
    assert.equal(position.index, 5);
  } finally {
    doc.destroy();
  }
});

test('a batch can remove, insert, change type and edit while keeping the other blocks', () => {
  const initial = markdownToJson('Delete\n\nKeep\n\nHeading\n\nEdit\n\nRemove');
  initial.content!.forEach((node, index) => { node.attrs = { id: 'p' + index }; });
  const doc = jsonToYDoc(initial);
  try {
    const before = fragment(doc).toArray();
    const next = applyOpsToJson(initial, [
      { op: 'delete', block_id: 'p4' },
      { op: 'replace', block_id: 'p2', markdown: '## Title' },
      { op: 'insert_after', block_id: 'p1', markdown: 'First\n\nSecond' },
      { op: 'replace', block_id: 'p3', markdown: 'Edited' },
      { op: 'delete', block_id: 'p0' },
    ]);
    applyToFragment(doc, next.json, next.changedBlockIds);
    const expected = jsonToYDoc(next.json);
    try {
      assert.deepEqual(yDocToJson(doc), yDocToJson(expected));
      assert.ok(fragment(doc).get(0) === before[1] && fragment(doc).get(4) === before[3]);
    } finally {
      expected.destroy();
    }
  } finally {
    doc.destroy();
  }
});

test('one comparison uses at most 65,536 pairs and a batch at most a million', () => {
  const budget = { cells: 1_000_000 };
  const rewrite = (size: number) => {
    const doc = documentWith(Array(size).fill('old').join(' '));
    try {
      const next = markdownToJson(Array(size).fill('new').join(' ')).content![0]!;
      updateBlock(doc, fragment(doc).get(0) as Y.XmlElement, next, budget);
      assert.equal(text(doc), Array(size).fill('new').join(' '));
    } finally {
      doc.destroy();
    }
  };
  rewrite(257);
  assert.equal(budget.cells, 1_000_000, 'too large for the table');
  for (let i = 0; i < 16; i++) rewrite(256);
  assert.equal(budget.cells, 1_000_000 - 15 * 65_536, 'the last table would exceed the edit budget');
});

test('blocks get their ids once, in a table that is read with other rows than it has too', () => {
  const doc = new Y.Doc();
  try {
    const made = (type: string, content: Y.XmlElement[] = []) => { const element = new Y.XmlElement(type); element.insert(0, content); return element; };
    const cells = (count: number) => Array.from({ length: count }, () => made('tableCell', [made('paragraph')]));
    fragment(doc).insert(0, [made('table', [made('tableRow', cells(40)), ...Array.from({ length: 40 }, () => made('tableRow', cells(1)))])]);
    const { json } = deriveContent(doc);
    assert.equal(json.content![0]!.content!.length, 80, 'one cell in each row');
    assert.deepEqual(deriveContent(doc).json, json);
    assert.equal(derivedIsBehind(doc, json), false);
    // As many rows as before, with other cells in them.
    fragment(doc).insert(1, [made('table', [made('tableRow', cells(29)), made('tableRow', cells(1)), ...Array.from({ length: 28 }, () => made('tableRow'))])]);
    const next = deriveContent(doc).json;
    assert.equal(next.content![1]!.content!.length, 30);
    assert.deepEqual(deriveContent(doc).json, next);
    assert.equal(derivedIsBehind(doc, next), false);
  } finally {
    doc.destroy();
  }
});
