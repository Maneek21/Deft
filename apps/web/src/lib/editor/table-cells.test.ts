import assert from 'node:assert/strict';
import test from 'node:test';
import { Editor, type JSONContent } from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { addColumnAfter, addColumnBefore, addRowAfter, deleteColumn, deleteRow } from '@tiptap/pm/tables';
import { prosemirrorJSONToYDoc, ySyncPluginKey } from '@tiptap/y-tiptap';
import { documentSchemaExtensions, getDocumentSchema } from '@deft/doc-schema/extensions';
import { createDocumentExtensions } from './document-extensions';

const line = (text = ''): JSONContent => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const cell = (words: string, colspan = 1, rowspan = 1): JSONContent => ({
  type: 'tableCell', attrs: { colspan, rowspan }, content: [line(words)],
});
function table(rows: (string | JSONContent)[][], headings = false): JSONContent {
  return {
    type: 'table',
    content: rows.map((row, index) => ({
      type: 'tableRow',
      content: row.map((item) => {
        const node = typeof item === 'string' ? cell(item) : item;
        return headings && !index ? { ...node, type: 'tableHeader' } : node;
      }),
    })),
  };
}

function stateOf(blocks: JSONContent[], libraryOnly = false) {
  const content = { type: 'doc', content: [...blocks, line()] };
  const provider = { awareness: {
    clientID: 1, getStates: () => new Map(), getLocalState: () => ({}),
    setLocalState() {}, setLocalStateField() {}, on() {}, off() {},
  } };
  const extensions = libraryOnly ? documentSchemaExtensions() : createDocumentExtensions({
    ydoc: prosemirrorJSONToYDoc(getDocumentSchema(), content, 'default'),
    provider: provider as never, user: { id: 'u', color: '#2563eb' }, nameFor: () => 'Mina', upload: null,
  });
  const editor = new Editor({ element: null, content, extensions });
  return EditorState.create({ doc: editor.schema.nodeFromJSON(content), plugins: editor.extensionManager.plugins });
}

function rowsOf(doc: PmNode) {
  const rows: string[][] = [];
  doc.descendants((node) => {
    if (node.type.name === 'tableRow') rows.push(node.content.content.map((item) => item.textContent));
  });
  return rows;
}

function placeOf(doc: PmNode, words: string) {
  let at = -1;
  doc.descendants((node, pos) => { if (node.text === words) at = pos; });
  assert.ok(at >= 0, words);
  return at;
}

test('typing keeps a short heading over its column and undo restores the original rows', () => {
  const live = stateOf([table([['Name'], ['Pen', '10', 'Mon']], true)]);
  const state = live.reconfigure({ plugins: [...live.plugins, history()] });
  const edited = state.apply(state.tr.insertText('s', placeOf(state.doc, 'Name') + 4));
  assert.deepEqual(rowsOf(edited.doc), [['Names', '', ''], ['Pen', '10', 'Mon']]);
  assert.equal(edited.doc.firstChild!.firstChild!.lastChild!.type.name, 'tableHeader');
  assert.ok(undo(edited, (tr) => {
    // The live editor receives undo from the collaboration binding.
    tr.setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: true });
    assert.ok(edited.apply(tr).doc.eq(state.doc));
  }));
});

test('a short row inside a nested table keeps its words on the left', () => {
  const inner = table([['A1'], ['A2', 'B2']]);
  const state = stateOf([table([[{ type: 'tableCell', content: [inner] }]])]);
  const edited = state.apply(state.tr.insertText('!', placeOf(state.doc, 'B2') + 2));
  assert.deepEqual(rowsOf(edited.doc).slice(1), [['A1', ''], ['A2', 'B2!']]);
});

test('deleting a short row keeps the other rows in their columns', () => {
  const cases: [string[][], string][] = [
    [[['A'], ['B'], ['C', 'D', 'E']], 'A'],
    [[['A', 'B'], ['C'], ['D', 'E'], ['F', 'G', 'H']], 'D'],
  ];
  for (const [rows, word] of cases) {
    const state = stateOf([table(rows)]);
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, word))));
    assert.ok(deleteRow(selected, (tr) => {
      const result = rowsOf(selected.apply(tr).doc);
      for (const row of rows) {
        const remaining = result.find((next) => next.includes(row[0]!));
        if (remaining || !row.includes(word)) assert.deepEqual(remaining?.slice(0, row.length), row);
      }
    }));
  }
});

test('a row stays left aligned when a merged cell moves to its end', () => {
  const state = stateOf([table([[cell('A', 3), cell('B', 3, 2)], ['C'], ['D']])]);
  const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'B'))));
  assert.ok(deleteRow(selected, (tr) => {
    const rows = rowsOf(selected.apply(tr).doc);
    assert.equal(rows.find((row) => row.includes('D'))?.[0], 'D');
  }));
});

test('a cell spanning two rows still counts toward the width of the second row', () => {
  const state = stateOf([table([[cell('A', 1, 2), 'B'], ['C'], ['D', 'E', 'F']])]);
  const edited = state.apply(state.tr.insertText('!', placeOf(state.doc, 'C') + 1));
  assert.deepEqual(rowsOf(edited.doc), [['A', 'B', ''], ['C!', ''], ['D', 'E', 'F']]);
});

test('adding a row below merged cells keeps the next short row in its column', () => {
  const state = stateOf([table([
    [cell('A', 3, 2), 'B', cell('C', 2, 2), 'D'],
    ['E'],
  ])]);
  const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'D'))));
  assert.ok(addRowAfter(selected, (tr) => {
    const rows = rowsOf(selected.apply(tr).doc);
    assert.equal(rows.find((row) => row.includes('E'))?.[0], 'E');
  }));
});

test('opening a table, moving the cursor and receiving a remote edit leave short rows alone', () => {
  const state = stateOf([table([['A1'], ['A2', 'B2']])]);
  const moved = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'A1'))));
  assert.deepEqual(rowsOf(state.doc), [['A1'], ['A2', 'B2']]);
  assert.ok(moved.doc.eq(state.doc));
  const remote = moved.tr.insertText('!').setMeta(ySyncPluginKey, { isChangeOrigin: true });
  assert.ok(moved.apply(remote).doc.eq(remote.doc));
});

test('deleting several blocks above a table keeps its short row in its columns', () => {
  const state = stateOf([line('One'), line('Two'), line('Three'), line('Four'), table([['Name'], ['Pen', '10', 'Mon']])]);
  const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'One') + 1, placeOf(state.doc, 'Four') + 2)));
  assert.equal(rowsOf(selected.apply(selected.tr.deleteSelection()).doc)[0]![0], 'Name');
});

test('adding a column keeps short rows under their headings', () => {
  const grid = [['A', 'B', 'C'], ['D', 'E', 'F', 'G'], ['H'], ['I', 'J', 'K']];
  for (const [command, word, headings, nested] of [
    [addColumnAfter, 'K', false, false],
    [addColumnBefore, 'G', true, false],
    [addColumnAfter, 'F', true, true],
  ] as const) {
    const inner = table(grid, headings);
    const state = stateOf([nested ? table([[{ type: 'tableCell', content: [inner] }]]) : inner]);
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, word))));
    assert.ok(command(selected, (tr) => {
      const rows = rowsOf(selected.apply(tr).doc);
      for (const expected of [
        ['A', 'B', 'C', '', ''], ['D', 'E', 'F', '', 'G'], ['H', '', '', '', ''], ['I', 'J', 'K', '', ''],
      ]) {
        assert.deepEqual(rows.find((cells) => cells.includes(expected[0]!)), expected);
      }
    }));
  }
});

test('a row without cells moves no words in the rows above it', () => {
  for (const [grid, rowGone] of [
    [[['A', 'B', 'C'], ['D', 'E'], [], ['G', 'H', 'I']], false],
    [[['A', 'B', 'C'], ['G', 'H', 'I'], ['D', 'E'], [], []], true],
  ] as const) {
    const state = stateOf([table(grid.map((cells) => [...cells]))]);
    const tr = state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'B'), placeOf(state.doc, 'C') + 1));
    if (rowGone) {
      let last = 0;
      state.doc.descendants((node, at) => { if (node.type.name === 'tableRow') last = at; });
      tr.delete(last, last + 2);
    }
    tr.replaceSelectionWith(state.schema.text('x'), true);
    const rows = rowsOf(state.apply(tr).doc);
    assert.deepEqual(rows.filter((cells) => cells[0]), [['A', 'x', ''], ...(rowGone ? [['G', 'H', 'I'], ['D', 'E', '']] : [['D', 'E', ''], ['G', 'H', 'I']])]);
    assert.equal(rows.length, 4);
  }
});

test('deleting a column at the end of a short row keeps the rest of the row in its columns', () => {
  const state = stateOf([table([['A', 'B'], ['C', 'D', 'E']])]);
  const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'B'))));
  assert.ok(deleteColumn(selected, (tr) => {
    assert.deepEqual(rowsOf(selected.apply(tr).doc), [['A', ''], ['C', 'E']]);
  }));
});

test('deleting a short row with the start of the next row or cell leaves the rest under its headings', () => {
  const inner = table([['X'], ['Y', 'Z']]);
  const nested = stateOf([table([[{ type: 'tableCell', content: [inner] }, 'Col2'], ['P', 'Q']])]);
  const selected = nested.apply(nested.tr.setSelection(TextSelection.create(nested.doc, placeOf(nested.doc, 'X'), placeOf(nested.doc, 'Col2') + 1)));
  assert.deepEqual(rowsOf(selected.apply(selected.tr.deleteSelection()).doc), [['', 'ol2'], ['P', 'Q']]);

  const one = stateOf([table([['X'], ['Name', 'Price', 'Date'], ['Pen', '10', 'Mon']])]);
  assert.deepEqual(rowsOf(one.apply(one.tr.delete(2, placeOf(one.doc, 'Price') - 2)).doc), [['', 'Price', 'Date'], ['Pen', '10', 'Mon']]);
});

test('another person\'s edit that this editor turns into a link keeps a short row in its columns', () => {
  const state = stateOf([table([['Name'], ['Pen', '10', 'Mon']])]);
  const at = placeOf(state.doc, 'Mon') + 3;
  const remote = state.apply(state.tr.insertText(' https://example.com ', at).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  assert.equal(rowsOf(remote.doc)[0]![0], 'Name');
});

test('typing across cells beside a merged cell leaves the same rows and selection as the table library', () => {
  const grid = table([
    ['A', 'B', '', '', '', ''],
    ['Cat', 'Dog', cell('E', 3, 2), 'F'],
    [cell('G', 2), ''],
  ]);
  const type = (state: EditorState) => {
    const selection = TextSelection.create(state.doc, placeOf(state.doc, 'Dog') + 1, placeOf(state.doc, 'Cat') + 1);
    const selected = state.apply(state.tr.setSelection(selection));
    return selected.apply(selected.tr.insertText('x'));
  };
  const ours = type(stateOf([grid]));
  const library = type(stateOf([grid], true));
  // Each editor generates its own block ids.
  const plain = (doc: PmNode) => JSON.stringify(doc.toJSON(), (key, value) => key === 'id' ? undefined : value);
  assert.equal(plain(ours.doc), plain(library.doc));
  assert.deepEqual(ours.selection.toJSON(), library.selection.toJSON());
});

test('deleting from above an even table leaves the remaining headings over their columns', () => {
  for (const [to, expected] of [['Name', ['', 'Price', 'Date']], ['Price', ['', '', 'Date']]] as const) {
    const state = stateOf([line('Above'), table([['Name', 'Price', 'Date'], ['Pen', '10', 'Mon']], true)]);
    const selection = TextSelection.create(state.doc, placeOf(state.doc, 'Above') + 5, placeOf(state.doc, to) + to.length);
    const selected = state.apply(state.tr.setSelection(selection));
    assert.deepEqual(rowsOf(selected.apply(selected.tr.deleteSelection()).doc), [expected, ['Pen', '10', 'Mon']]);
  }
});

test('typing over cells below a short row keeps the full row in its columns', () => {
  for (const middle of [['G', 'H'], ['G'], []]) {
    const state = stateOf([table([['A', 'B', 'C'], middle, ['D', 'E', 'F']])]);
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, placeOf(state.doc, 'E'), placeOf(state.doc, 'F') + 1)));
    const rows = rowsOf(selected.apply(selected.tr.insertText('x')).doc);
    assert.deepEqual(rows, [['A', 'B', 'C'], ['G', 'H', ''].map((word) => (middle.includes(word) ? word : '')), ['D', 'x', '']]);
  }
});

test('deleting a row without cells and the next row\'s first cell keeps the rest in its columns', () => {
  const state = stateOf([table([[], ['Name', 'Price', 'Date'], ['Pen', '10', 'Mon']])]);
  const edited = state.apply(state.tr.delete(2, placeOf(state.doc, 'Price') - 2));
  assert.deepEqual(rowsOf(edited.doc), [['', 'Price', 'Date'], ['Pen', '10', 'Mon']]);
});
