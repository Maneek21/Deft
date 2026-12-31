import assert from 'node:assert/strict';
import test from 'node:test';
import { Editor, type Extensions, type JSONContent } from '@tiptap/core';
import { history, undo, undoDepth } from '@tiptap/pm/history';
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { DecorationSet } from '@tiptap/pm/view';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { documentSchemaExtensions, getDocumentSchema } from '@deft/doc-schema/extensions';
import {
  extractDocumentHeadings,
  transactionCouldAffectHeadings,
  transactionsCouldAffectHeadings,
} from '@/components/documents/table-of-contents-node';
import { registerBuiltInCommands } from './built-in-commands';
import { filterCommands, slashRegistry, type EditorSurface } from './commands';
import { createDocumentExtensions, createDocumentReadOnlyExtensions } from './document-extensions';

function mockProvider() {
  return {
    on() {},
    off() {},
    awareness: {
      clientID: 1,
      getStates: () => new Map(),
      getLocalState: () => ({}),
      setLocalState() {},
      setLocalStateField() {},
      on() {},
      off() {},
    },
  };
}

function createLiveEditor(content: JSONContent) {
  const ydoc = prosemirrorJSONToYDoc(getDocumentSchema(), content, 'default');
  const extensions = createDocumentExtensions({
    ydoc,
    provider: mockProvider() as never,
    user: { id: 'u-ana', color: '#2563eb' },
    nameFor: () => 'Ana',
    upload: null,
  });
  const editor = new Editor({ element: null, content, extensions });
  return { editor, ydoc, extensions };
}

function createReadOnlyEditor(content: JSONContent) {
  const extensions = createDocumentReadOnlyExtensions();
  const editor = new Editor({ element: null, editable: false, content, extensions });
  return { editor, extensions };
}

const HANDBOOK_DOC: JSONContent = {
  type: 'doc',
  content: [
    { type: 'tableOfContents', attrs: { id: 'toc-handbook' } },
    { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Purpose' }] },
    { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Why this handbook exists.' }] },
    { type: 'heading', attrs: { id: 'h-2', level: 2 }, content: [{ type: 'text', text: 'How it works' }] },
    { type: 'heading', attrs: { id: 'h-3', level: 2 }, content: [{ type: 'text', text: 'Who to ask' }] },
    { type: 'heading', attrs: { id: 'h-4', level: 2 }, content: [{ type: 'text', text: 'Related pages' }] },
  ],
};

test('extractDocumentHeadings orders H1-H3, includes visible containers and open toggles, and skips closed toggles', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-1' } },
      { type: 'heading', attrs: { id: 'h1', level: 1 }, content: [{ type: 'text', text: 'Overview' }] },
      { type: 'heading', attrs: { id: 'h2', level: 2 }, content: [{ type: 'text', text: 'Setup' }] },
      { type: 'heading', attrs: { id: 'h3', level: 3 }, content: [{ type: 'text', text: 'Install' }] },
      {
        type: 'callout',
        attrs: { id: 'c1', emoji: '💡' },
        content: [
          { type: 'heading', attrs: { id: 'h-callout', level: 2 }, content: [{ type: 'text', text: 'In callout' }] },
        ],
      },
      {
        type: 'details',
        attrs: { id: 't-closed', open: false },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Folded' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'heading', attrs: { id: 'h-hidden', level: 2 }, content: [{ type: 'text', text: 'Hidden section' }] },
              {
                type: 'details',
                attrs: { id: 't-open-inside-closed', open: true },
                content: [
                  { type: 'detailsSummary', content: [{ type: 'text', text: 'Inner open' }] },
                  {
                    type: 'detailsContent',
                    content: [
                      { type: 'heading', attrs: { id: 'h-inner-hidden', level: 3 }, content: [{ type: 'text', text: 'Hidden inner' }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'details',
        attrs: { id: 't-default-closed' },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Default closed' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'heading', attrs: { id: 'h-default-hidden', level: 2 }, content: [{ type: 'text', text: 'Default hidden' }] },
            ],
          },
        ],
      },
      {
        type: 'details',
        attrs: { id: 't-open', open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Expanded' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'heading', attrs: { id: 'h-open', level: 2 }, content: [{ type: 'text', text: 'Open toggle heading' }] },
              {
                type: 'details',
                attrs: { id: 't-nested-closed', open: false },
                content: [
                  { type: 'detailsSummary', content: [{ type: 'text', text: 'Nested folded' }] },
                  {
                    type: 'detailsContent',
                    content: [
                      { type: 'heading', attrs: { id: 'h-nested-hidden', level: 3 }, content: [{ type: 'text', text: 'Nested hidden' }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  const rows = extractDocumentHeadings(doc);
  assert.deepEqual(
    rows.map(({ level, label }) => ({ level, label })),
    [
      { level: 1, label: 'Overview' },
      { level: 2, label: 'Setup' },
      { level: 3, label: 'Install' },
      { level: 2, label: 'In callout' },
      { level: 2, label: 'Open toggle heading' },
    ],
  );
  for (const row of rows) {
    assert.equal(doc.nodeAt(row.pos), row.node, `position ${row.pos} resolves to exact heading node`);
  }
});

test('extractDocumentHeadings preserves distinct positions for duplicate headings', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { id: 'dup-1', level: 2 }, content: [{ type: 'text', text: 'Details' }] },
      { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle copy' }] },
      { type: 'heading', attrs: { id: 'dup-2', level: 2 }, content: [{ type: 'text', text: 'Details' }] },
    ],
  });

  const rows = extractDocumentHeadings(doc);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.label, 'Details');
  assert.equal(rows[1]!.label, 'Details');
  assert.ok(rows[0]!.pos < rows[1]!.pos);
  assert.notEqual(rows[0]!.node, rows[1]!.node);
  assert.equal(doc.nodeAt(rows[0]!.pos), rows[0]!.node);
  assert.equal(doc.nodeAt(rows[1]!.pos), rows[1]!.node);
});

test('extractDocumentHeadings handles blank headings, split marks, hardBreak, and omits nativeMention attributes', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { id: 'h-empty', level: 2 } },
      { type: 'heading', attrs: { id: 'h-spaces', level: 3 }, content: [{ type: 'text', text: '   \t  ' }] },
      {
        type: 'heading',
        attrs: { id: 'h-split', level: 1 },
        content: [
          { type: 'text', text: 'Re', marks: [{ type: 'bold' }] },
          { type: 'text', text: 'lease   ' },
          { type: 'hardBreak' },
          { type: 'text', text: '  plan', marks: [{ type: 'italic' }] },
        ],
      },
      {
        type: 'heading',
        attrs: { id: 'h-mention', level: 2 },
        content: [
          { type: 'text', text: 'Owner ' },
          { type: 'nativeMention', attrs: { kind: 'person', id: 'user_private_42' } },
          { type: 'text', text: ' handoff' },
        ],
      },
      {
        type: 'heading',
        attrs: { id: 'h-only-mention', level: 2 },
        content: [
          { type: 'nativeMention', attrs: { kind: 'document', id: 'doc_secret_99' } },
        ],
      },
    ],
  });

  const rows = extractDocumentHeadings(doc);
  assert.deepEqual(
    rows.map(({ level, label }) => ({ level, label })),
    [
      { level: 2, label: 'Untitled' },
      { level: 3, label: 'Untitled' },
      { level: 1, label: 'Release plan' },
      { level: 2, label: 'Owner handoff' },
      { level: 2, label: 'Untitled' },
    ],
  );
  for (const row of rows) {
    assert.ok(!row.label.includes('user_private_42'));
    assert.ok(!row.label.includes('doc_secret_99'));
    assert.ok(!row.label.includes('deft:'));
  }
});

test('extractDocumentHeadings shares one WeakMap scan per immutable doc across multiple TOC markers', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-a' } },
      { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'First' }] },
      { type: 'tableOfContents', attrs: { id: 'toc-b' } },
      { type: 'heading', attrs: { id: 'h-2', level: 2 }, content: [{ type: 'text', text: 'Second' }] },
    ],
  });

  let scans = 0;
  const origDescendants = doc.descendants.bind(doc);
  doc.descendants = ((...args: Parameters<typeof doc.descendants>) => {
    scans += 1;
    return origDescendants(...args);
  }) as typeof doc.descendants;

  const first = extractDocumentHeadings(doc);
  const second = extractDocumentHeadings(doc);
  assert.equal(first, second, 'same immutable doc returns cached array reference');
  assert.equal(scans, 1, 'doc is traversed exactly once across multiple markers');

  const updatedDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-a' } },
      { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Renamed' }] },
    ],
  });
  const third = extractDocumentHeadings(updatedDoc);
  assert.notEqual(third, first);
  assert.deepEqual(third.map((r) => r.label), ['Renamed']);
});

test('toc slash command is registered strictly for the document surface and guards read-only editors', () => {
  registerBuiltInCommands();
  const toc = slashRegistry.all().find((cmd) => cmd.id === 'toc');
  assert.ok(toc, 'toc command is registered');
  assert.equal(toc.group, 'insert');
  assert.equal(toc.label, 'Table of contents');
  assert.equal(toc.description, 'Jump to a heading');
  assert.deepEqual(toc.keywords, ['toc', 'contents', 'outline']);
  assert.deepEqual(toc.surfaces, ['document']);
  assert.ok(toc.icon, 'toc command carries an icon');

  for (const query of ['toc', 'contents', 'outline', 'table of contents']) {
    assert.ok(
      filterCommands(slashRegistry.all(), query, 'document').some((cmd) => cmd.id === 'toc'),
      `document surface matches query "${query}"`,
    );
  }

  const otherSurfaces: EditorSurface[] = ['chat', 'note', 'task', 'task-comment', 'canvas'];
  for (const surface of otherSurfaces) {
    assert.equal(slashRegistry.forSurface(surface).some((cmd) => cmd.id === 'toc'), false, `absent on ${surface}`);
    assert.equal(filterCommands(slashRegistry.all(), 'toc', surface).length, 0, `query "toc" empty on ${surface}`);
  }

  // Read-only guard does not touch chain() for either /toc or /tasks.
  const tasks = slashRegistry.all().find((cmd) => cmd.id === 'tasks');
  assert.ok(tasks, 'tasks command is registered');
  for (const cmd of [toc, tasks]) {
    let chainCalled = false;
    cmd.run({
      editor: {
        isEditable: false,
        chain: () => {
          chainCalled = true;
          throw new Error('should not run');
        },
      } as never,
      range: { from: 1, to: 5 },
      surface: 'document',
    });
    assert.equal(chainCalled, false, `read-only guard blocks ${cmd.id}`);
  }

  // Editable invocation runs a single focus -> deleteRange -> insertContentAt -> command -> run chain.
  const calls: unknown[] = [];
  const chainStub = {
    focus() {
      calls.push('focus');
      return this;
    },
    deleteRange(range: { from: number; to: number }) {
      calls.push(['deleteRange', range]);
      return this;
    },
    insertContentAt(pos: number, content: unknown) {
      calls.push(['insertContentAt', pos, content]);
      return this;
    },
    command(fn: unknown) {
      calls.push(['command', typeof fn]);
      return this;
    },
    run() {
      calls.push('run');
      return true;
    },
  };
  toc.run({
    editor: { isEditable: true, chain: () => chainStub } as never,
    range: { from: 1, to: 5 },
    surface: 'document',
  });
  assert.deepEqual(calls, [
    'focus',
    ['deleteRange', { from: 1, to: 5 }],
    ['insertContentAt', 1, { type: 'tableOfContents' }],
    ['command', 'function'],
    'run',
  ]);
});

test('document schema omits column nodes and allows tableOfContents and taskView inside detailsContent toggles', () => {
  const schema = getDocumentSchema();
  assert.equal(schema.nodes.column, undefined, 'column node is not part of the document schema');
  const detailsContent = schema.nodes.detailsContent;
  assert.ok(detailsContent, 'detailsContent node exists');
  assert.equal(detailsContent.spec.content, 'block+');
  assert.ok(
    detailsContent.contentMatch.matchType(schema.nodes.tableOfContents!) !== null,
    'detailsContent allows tableOfContents',
  );
  assert.ok(
    detailsContent.contentMatch.matchType(schema.nodes.taskView!) !== null,
    'detailsContent allows taskView',
  );
});

function createHistoryEditor(content: JSONContent): Editor {
  const editor = new Editor({
    element: null,
    content,
    extensions: documentSchemaExtensions(),
  });
  editor.registerPlugin(history());
  return editor;
}

function findSlashRange(editor: Editor, query: string): { from: number; to: number } {
  let from = -1;
  let to = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(query)) {
      const idx = node.text.indexOf(query);
      from = pos + idx;
      to = from + query.length;
      return false;
    }
    return true;
  });
  assert.ok(from >= 0 && to > from, `found slash query "${query}" in document`);
  return { from, to };
}

for (const spec of [
  { id: 'toc', query: '/toc', nodeType: 'tableOfContents' },
  { id: 'tasks', query: '/tasks', nodeType: 'taskView' },
] as const) {
  test(`/${spec.id} places caret below the inserted ${spec.nodeType} in one transaction across doc and toggle contexts`, () => {
    registerBuiltInCommands();
    const cmd = slashRegistry.all().find((item) => item.id === spec.id);
    assert.ok(cmd, `${spec.id} command is registered`);

    // 1. At end of document: inserts empty paragraph below, typing "abc" keeps block intact, single undo removes both.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: spec.query }] }],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;
        let txCount = 0;
        editor.on('transaction', () => {
          txCount += 1;
        });

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(txCount, 1, `${spec.id} end-of-doc runs in one transaction`);
        assert.equal(undoDepth(editor.state), 1, `${spec.id} end-of-doc records one undo step`);
        assert.equal(editor.state.doc.childCount, 2);
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).type.name, 'paragraph');
        assert.equal(editor.state.doc.child(1).textContent, '');
        assert.equal(editor.state.selection instanceof NodeSelection, false);
        assert.equal(editor.state.selection instanceof TextSelection, true);
        assert.equal(editor.state.selection.$from.parent.type.name, 'paragraph');

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc), `${spec.id} single undo removes block and created paragraph`);
        assert.equal(undoDepth(editor.state), 0);

        // Re-run and simulate typing "abc" immediately after insertion.
        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        assert.equal(editor.state.doc.childCount, 2);
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).type.name, 'paragraph');
        assert.equal(editor.state.doc.child(1).textContent, 'abc');
      } finally {
        editor.destroy();
      }
    }

    // 2. Before an existing paragraph: moves cursor into it without inserting an extra blank line.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: spec.query }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Existing' }] },
        ],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;
        let txCount = 0;
        editor.on('transaction', () => {
          txCount += 1;
        });

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(txCount, 1);
        assert.equal(undoDepth(editor.state), 1);
        assert.equal(editor.state.doc.childCount, 2, 'no unnecessary blank paragraph inserted');
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).type.name, 'paragraph');
        assert.equal(editor.state.doc.child(1).textContent, 'Existing');
        assert.equal(editor.state.selection instanceof TextSelection, true);

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc));

        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        assert.equal(editor.state.doc.childCount, 2);
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).textContent, 'abcExisting');
      } finally {
        editor.destroy();
      }
    }

    // 3. Before a non-textblock sibling (horizontalRule): inserts an empty paragraph between them.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: spec.query }] },
          { type: 'horizontalRule' },
        ],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;
        let txCount = 0;
        editor.on('transaction', () => {
          txCount += 1;
        });

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(txCount, 1);
        assert.equal(undoDepth(editor.state), 1);
        assert.equal(editor.state.doc.childCount, 3);
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).type.name, 'paragraph');
        assert.equal(editor.state.doc.child(2).type.name, 'horizontalRule');
        assert.equal(editor.state.selection instanceof TextSelection, true);

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc));

        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        assert.equal(editor.state.doc.child(0).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(1).textContent, 'abc');
        assert.equal(editor.state.doc.child(2).type.name, 'horizontalRule');
      } finally {
        editor.destroy();
      }
    }

    // 4. Inside a toggle (detailsContent) at the end of the container.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [
          {
            type: 'details',
            attrs: { open: true },
            content: [
              { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
              {
                type: 'detailsContent',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: spec.query }] }],
              },
            ],
          },
        ],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;
        let txCount = 0;
        editor.on('transaction', () => {
          txCount += 1;
        });

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(txCount, 1);
        assert.equal(undoDepth(editor.state), 1);
        const detailsContent = editor.state.doc.child(0).child(1);
        assert.equal(detailsContent.type.name, 'detailsContent');
        assert.equal(detailsContent.childCount, 2);
        assert.equal(detailsContent.child(0).type.name, spec.nodeType);
        assert.equal(detailsContent.child(1).type.name, 'paragraph');
        assert.equal(detailsContent.child(1).textContent, '');
        assert.equal(editor.state.selection instanceof TextSelection, true);

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc));

        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        const afterContent = editor.state.doc.child(0).child(1);
        assert.equal(afterContent.childCount, 2);
        assert.equal(afterContent.child(0).type.name, spec.nodeType);
        assert.equal(afterContent.child(1).textContent, 'abc');
      } finally {
        editor.destroy();
      }
    }

    // 5. Inside a toggle (detailsContent) before a following paragraph.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [
          {
            type: 'details',
            attrs: { open: true },
            content: [
              { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
              {
                type: 'detailsContent',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: spec.query }] },
                  { type: 'paragraph', content: [{ type: 'text', text: 'Following' }] },
                ],
              },
            ],
          },
        ],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;
        let txCount = 0;
        editor.on('transaction', () => {
          txCount += 1;
        });

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(txCount, 1);
        assert.equal(undoDepth(editor.state), 1);
        const detailsContent = editor.state.doc.child(0).child(1);
        assert.equal(detailsContent.childCount, 2, 'no extra blank line inside toggle');
        assert.equal(detailsContent.child(0).type.name, spec.nodeType);
        assert.equal(detailsContent.child(1).textContent, 'Following');
        assert.equal(editor.state.selection instanceof TextSelection, true);

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc));

        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        const afterContent = editor.state.doc.child(0).child(1);
        assert.equal(afterContent.childCount, 2);
        assert.equal(afterContent.child(0).type.name, spec.nodeType);
        assert.equal(afterContent.child(1).textContent, 'abcFollowing');
      } finally {
        editor.destroy();
      }
    }

    // 6. Mid-paragraph inline split keeps cursor in the trailing text line below the inserted block.
    {
      const editor = createHistoryEditor({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `Hello ${spec.query} world` }] }],
      });
      try {
        const range = findSlashRange(editor, spec.query);
        editor.commands.setTextSelection(range.to);
        const beforeDoc = editor.state.doc;

        cmd.run({ editor, range, surface: 'document' });

        assert.equal(undoDepth(editor.state), 1);
        assert.equal(editor.state.doc.childCount, 3);
        assert.equal(editor.state.doc.child(0).textContent, 'Hello ');
        assert.equal(editor.state.doc.child(1).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(2).textContent, ' world');
        assert.equal(editor.state.selection instanceof TextSelection, true);

        assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
        assert.ok(editor.state.doc.eq(beforeDoc));

        cmd.run({ editor, range, surface: 'document' });
        editor.view.dispatch(editor.state.tr.insertText('abc'));
        assert.equal(editor.state.doc.child(1).type.name, spec.nodeType);
        assert.equal(editor.state.doc.child(2).textContent, 'abc world');
      } finally {
        editor.destroy();
      }
    }
  });
}

function inspectMode(label: string, build: () => { editor: Editor; extensions: Extensions }) {
  test(`${label}: registers TableOfContentsWithView preserving div[data-table-of-contents] serialization, tocFocus plugin, and block id`, () => {
    const { editor } = build();
    try {
      const tocExts = editor.extensionManager.extensions.filter((ext) => ext.name === 'tableOfContents');
      assert.equal(tocExts.length, 1);

      const tocFocusPlugins = editor.extensionManager.plugins.filter((plugin) =>
        String((plugin as { key?: string }).key ?? '').startsWith('tocFocus'),
      );
      assert.equal(tocFocusPlugins.length, 1, 'registers exactly one tocFocus ProseMirror plugin');

      const tocSpec = editor.schema.nodes.tableOfContents!;
      assert.ok(tocSpec.spec.parseDOM?.some((rule) => rule.tag === 'div[data-table-of-contents]'));

      const node = tocSpec.create({ id: 'toc-handbook' });
      const [tag, attrs] = tocSpec.spec.toDOM!(node) as unknown as [string, Record<string, unknown>];
      assert.equal(tag, 'div');
      assert.equal(attrs['data-table-of-contents'], '');
      assert.equal(attrs['data-id'], 'toc-handbook');

      assert.equal(editor.state.doc.firstChild!.type.name, 'tableOfContents');
      assert.equal(editor.state.doc.firstChild!.attrs.id, 'toc-handbook');

      // Exercise tocFocus plugin state mapping on insert before target, deletion, and explicit clear.
      const plugin = tocFocusPlugins[0]!;
      const rows = extractDocumentHeadings(editor.state.doc);
      const target = rows[1]!;
      const state0 = EditorState.create({ doc: editor.state.doc, plugins: [plugin] });
      const state1 = state0.apply(state0.tr.setMeta(plugin, { pos: target.pos, node: target.node }).setMeta('addToHistory', false));
      const decos1 = plugin.props.decorations!.call(plugin, state1);
      assert.ok(decos1 instanceof DecorationSet && decos1.find(target.pos, target.pos + target.node.nodeSize).length === 1);

      // Insert a paragraph before the heading: position maps forward and decoration follows.
      const para = editor.schema.nodes.paragraph!.create(null, editor.schema.text('Prepended'));
      const state2 = state1.apply(state1.tr.insert(0, para));
      const shiftedPos = target.pos + para.nodeSize;
      assert.equal(state2.doc.nodeAt(shiftedPos), target.node);
      const decos2 = plugin.props.decorations!.call(plugin, state2);
      assert.ok(decos2 instanceof DecorationSet && decos2.find(shiftedPos, shiftedPos + target.node.nodeSize).length === 1);

      // Deleting the focused heading clears tocFocus state cleanly.
      const state3 = state2.apply(state2.tr.delete(shiftedPos, shiftedPos + target.node.nodeSize));
      assert.equal(plugin.getState(state3), null);

      // Explicit meta null clears focus state cleanly.
      const state4 = state1.apply(state1.tr.setMeta(plugin, null).setMeta('addToHistory', false));
      assert.equal(plugin.getState(state4), null);
    } finally {
      editor.destroy();
    }
  });
}

inspectMode('live document editor', () => createLiveEditor(HANDBOOK_DOC));
inspectMode('read-only document editor', () => createReadOnlyEditor(HANDBOOK_DOC));

test('opening a handbook document with a tableOfContents marker produces zero mutations in live and read-only modes', () => {
  const { editor: live, ydoc } = createLiveEditor(HANDBOOK_DOC);
  let yjsUpdates = 0;
  ydoc.on('update', () => { yjsUpdates += 1; });
  try {
    const state = EditorState.create({
      doc: live.schema.nodeFromJSON(HANDBOOK_DOC),
      plugins: live.extensionManager.plugins,
    });
    const moved = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3)));
    assert.ok(moved.doc.eq(state.doc));
    assert.equal(yjsUpdates, 0);
  } finally {
    live.destroy();
  }

  const { editor: ro } = createReadOnlyEditor(HANDBOOK_DOC);
  try {
    ro.commands.setContent(HANDBOOK_DOC, { emitUpdate: false });
    assert.equal(ro.state.doc.childCount, HANDBOOK_DOC.content!.length);
    assert.equal(ro.state.doc.firstChild!.type.name, 'tableOfContents');
    assert.equal(ro.state.doc.firstChild!.attrs.id, 'toc-handbook');
  } finally {
    ro.destroy();
  }
});

test('transactionCouldAffectHeadings fast-skips inline non-heading edits and flags heading or structural changes', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-1' } },
      { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Body paragraph text' }] },
      { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Section title' }] },
      {
        type: 'details',
        attrs: { id: 't-1', open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Toggle summary' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'paragraph', attrs: { id: 'p-in-toggle' }, content: [{ type: 'text', text: 'Nested paragraph' }] },
              { type: 'heading', attrs: { id: 'h-in-toggle', level: 3 }, content: [{ type: 'text', text: 'Nested heading' }] },
            ],
          },
        ],
      },
    ],
  });

  const positions: Record<string, number> = {};
  doc.descendants((node, pos) => {
    const id = typeof node.attrs.id === 'string' ? node.attrs.id : null;
    if (id) {
      positions[id] = pos;
    }
    if (node.type.name === 'detailsSummary') {
      positions.summary = pos;
    }
    return true;
  });

  const state = EditorState.create({ doc });

  // Selection-only transaction does not change the document.
  const selectionOnly = state.tr.setSelection(TextSelection.create(doc, positions['p-1']! + 2));
  assert.equal(transactionCouldAffectHeadings(selectionOnly), false);

  // Inline insert and delete inside an ordinary paragraph fast-skip.
  const paraInsert = state.tr.insertText(' added', positions['p-1']! + 5);
  assert.equal(transactionCouldAffectHeadings(paraInsert), false);
  const paraDelete = state.tr.delete(positions['p-1']! + 2, positions['p-1']! + 6);
  assert.equal(transactionCouldAffectHeadings(paraDelete), false);

  // Inline edit inside detailsSummary or a paragraph inside detailsContent fast-skips.
  const summaryInsert = state.tr.insertText(' more', positions.summary! + 4);
  assert.equal(transactionCouldAffectHeadings(summaryInsert), false);
  const nestedParaInsert = state.tr.insertText(' words', positions['p-in-toggle']! + 4);
  assert.equal(transactionCouldAffectHeadings(nestedParaInsert), false);

  // Inline insert or delete inside a heading flags the transaction.
  const headingInsert = state.tr.insertText(' updated', positions['h-1']! + 5);
  assert.equal(transactionCouldAffectHeadings(headingInsert), true);
  const headingDelete = state.tr.delete(positions['h-1']! + 1, positions['h-1']! + 4);
  assert.equal(transactionCouldAffectHeadings(headingDelete), true);

  // Structural paragraph split, cross-block delete, and block insert flag the transaction.
  const paraSplit = state.tr.split(positions['p-1']! + 5);
  assert.equal(transactionCouldAffectHeadings(paraSplit), true);
  const crossBlockDelete = state.tr.delete(positions['p-1']! + 5, positions['h-1']! + 3);
  assert.equal(transactionCouldAffectHeadings(crossBlockDelete), true);
  const blockInsert = state.tr.insert(
    positions['p-1']!,
    schema.nodes.paragraph!.create({ id: 'p-new' }, schema.text('Inserted block')),
  );
  assert.equal(transactionCouldAffectHeadings(blockInsert), true);

  // Attribute updates on heading level or toggle open state flag the transaction.
  const headingNode = doc.nodeAt(positions['h-1']!)!;
  const levelChange = state.tr.setNodeMarkup(positions['h-1']!, undefined, {
    ...headingNode.attrs,
    level: 3,
  });
  assert.equal(transactionCouldAffectHeadings(levelChange), true);
  const toggleNode = doc.nodeAt(positions['t-1']!)!;
  const toggleClose = state.tr.setNodeMarkup(positions['t-1']!, undefined, {
    ...toggleNode.attrs,
    open: false,
  });
  assert.equal(transactionCouldAffectHeadings(toggleClose), true);

  // Multi-step transaction with an inline paragraph edit followed by a heading edit flags the transaction.
  const mixed = state.tr.insertText('x', positions['p-1']! + 2);
  const mappedHeadingPos = mixed.mapping.map(positions['h-1']!) + 2;
  mixed.insertText('y', mappedHeadingPos);
  assert.equal(transactionCouldAffectHeadings(mixed), true);
});

test('transactionsCouldAffectHeadings checks appendedTransactions when the root transaction cannot affect headings', () => {
  const schema = getDocumentSchema();
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-1' } },
      { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Body paragraph' }] },
      { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Title' }] },
    ],
  });

  let paraPos = -1;
  let headingPos = -1;
  doc.descendants((node, pos) => {
    if (node.attrs.id === 'p-1') {
      paraPos = pos;
    }
    if (node.attrs.id === 'h-1') {
      headingPos = pos;
    }
    return true;
  });

  const state0 = EditorState.create({ doc });
  const rootPara = state0.tr.insertText('!', paraPos + 2);
  const state1 = state0.apply(rootPara);
  const appendedPara = state1.tr.insertText('?', paraPos + 3);
  const mappedHeadingPos = rootPara.mapping.map(headingPos);
  const appendedHeading = state1.tr.insertText(' synced', mappedHeadingPos + 1);
  const selectionOnly = state0.tr.setSelection(TextSelection.create(doc, paraPos + 2));

  assert.equal(transactionCouldAffectHeadings(rootPara), false);
  assert.equal(transactionsCouldAffectHeadings(rootPara, []), false);
  assert.equal(transactionsCouldAffectHeadings(rootPara, [appendedPara]), false);
  assert.equal(transactionsCouldAffectHeadings(rootPara, [appendedHeading]), true);
  assert.equal(transactionsCouldAffectHeadings(selectionOnly, [appendedHeading]), true);

  // Verify with a real ProseMirror appendTransaction plugin mutating a heading after a paragraph-only root edit.
  let triggered = false;
  const appendHeadingPlugin = new Plugin({
    key: new PluginKey('testAppendHeadingEdit'),
    appendTransaction(transactions, _oldState, newState) {
      if (triggered || !transactions.some((tr) => tr.docChanged)) {
        return null;
      }
      let targetPos = -1;
      newState.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.attrs.id === 'h-1') {
          targetPos = pos;
          return false;
        }
        return true;
      });
      if (targetPos < 0) {
        return null;
      }
      triggered = true;
      return newState.tr.insertText(' appended', targetPos + 1);
    },
  });
  const pluginState = EditorState.create({ doc, plugins: [appendHeadingPlugin] });
  const applied = pluginState.applyTransaction(pluginState.tr.insertText('x', paraPos + 2));
  const [rootTx, ...appendedTxs] = applied.transactions;
  assert.ok(rootTx, 'root transaction returned');
  assert.equal(transactionCouldAffectHeadings(rootTx), false, 'root transaction is paragraph-only');
  assert.equal(appendedTxs.length, 1, 'plugin appended one heading transaction');
  assert.equal(transactionsCouldAffectHeadings(rootTx, appendedTxs), true, 'batch classifier catches appended heading edit');
});

test('table slash command ranks before Table of contents for /table while /toc and /contents rank Table of contents first', () => {
  registerBuiltInCommands();
  const tableCmd = slashRegistry.all().find((cmd) => cmd.id === 'table');
  assert.ok(tableCmd, 'table command is registered');
  assert.equal(tableCmd.group, 'insert');
  assert.equal(tableCmd.label, 'Table');
  assert.deepEqual(tableCmd.surfaces, ['document']);
  assert.ok(tableCmd.icon, 'table command carries an icon');

  const forTable = filterCommands(slashRegistry.all(), 'table', 'document');
  assert.equal(forTable[0]?.id, 'table', '/table ranks Table first');
  assert.equal(forTable[1]?.id, 'toc', '/table still offers Table of contents second');

  for (const query of ['toc', 'contents']) {
    const matches = filterCommands(slashRegistry.all(), query, 'document');
    assert.equal(matches[0]?.id, 'toc', `/${query} ranks Table of contents first`);
  }

  const otherSurfaces: EditorSurface[] = ['chat', 'note', 'task', 'task-comment', 'canvas'];
  for (const surface of otherSurfaces) {
    assert.equal(slashRegistry.forSurface(surface).some((cmd) => cmd.id === 'table'), false, `table absent on ${surface}`);
  }

  let chainCalled = false;
  tableCmd.run({
    editor: {
      isEditable: false,
      chain: () => {
        chainCalled = true;
        throw new Error('should not run');
      },
    } as never,
    range: { from: 1, to: 7 },
    surface: 'document',
  });
  assert.equal(chainCalled, false, 'read-only guard blocks /table');
});

test('/table inserts a 3x3 header table with cursor in the first cell, restores text on one undo, and matches toolbar in callout, toggle and table', () => {
  registerBuiltInCommands();
  const tableCmd = slashRegistry.all().find((cmd) => cmd.id === 'table');
  assert.ok(tableCmd, 'table command is registered');

  // 1. Plain paragraph: deletes /table, inserts 3x3 table with header row, cursor in first cell, single undo restores /table.
  {
    const editor = createHistoryEditor({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '/table' }] }],
    });
    try {
      const range = findSlashRange(editor, '/table');
      editor.commands.setTextSelection(range.to);
      const beforeDoc = editor.state.doc;
      let txCount = 0;
      editor.on('transaction', () => { txCount += 1; });

      tableCmd.run({ editor, range, surface: 'document' });

      assert.equal(txCount, 1, '/table runs in one transaction');
      assert.equal(undoDepth(editor.state), 1, '/table records one undo step');
      assert.equal(editor.state.doc.textContent.includes('/table'), false, 'typed /table is removed');
      const table = editor.state.doc.firstChild!;
      assert.equal(table.type.name, 'table');
      assert.equal(table.childCount, 3, '3 rows');
      assert.equal(table.child(0).childCount, 3, '3 columns in header row');
      assert.equal(table.child(0).child(0).type.name, 'tableHeader', 'first row uses header cells');
      assert.equal(table.child(1).child(0).type.name, 'tableCell', 'body rows use data cells');
      assert.equal(editor.state.selection instanceof TextSelection, true);
      assert.equal(editor.state.selection.$from.node(editor.state.selection.$from.depth - 1).type.name, 'tableHeader');

      assert.equal(undo(editor.state, editor.view.dispatch.bind(editor.view)), true);
      assert.ok(editor.state.doc.eq(beforeDoc), 'one undo brings /table back');
      assert.equal(undoDepth(editor.state), 0);

      // Re-run and verify typing lands in the first header cell.
      tableCmd.run({ editor, range, surface: 'document' });
      editor.view.dispatch(editor.state.tr.insertText('Header'));
      assert.equal(editor.state.doc.firstChild!.child(0).child(0).textContent, 'Header');
    } finally {
      editor.destroy();
    }
  }

  // 2. Inside a callout, toggle, and existing table: matches clicking the toolbar Table button on an empty line there.
  const contexts: Array<[string, JSONContent, JSONContent]> = [
    [
      'callout',
      { type: 'doc', content: [{ type: 'callout', attrs: { emoji: '💡' }, content: [{ type: 'paragraph' }] }] },
      { type: 'doc', content: [{ type: 'callout', attrs: { emoji: '💡' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '/table' }] }] }] },
    ],
    [
      'toggle',
      {
        type: 'doc',
        content: [{
          type: 'details',
          attrs: { open: true },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
            { type: 'detailsContent', content: [{ type: 'paragraph' }] },
          ],
        }],
      },
      {
        type: 'doc',
        content: [{
          type: 'details',
          attrs: { open: true },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
            { type: 'detailsContent', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/table' }] }] },
          ],
        }],
      },
    ],
    [
      'table',
      {
        type: 'doc',
        content: [{
          type: 'table',
          content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }],
        }],
      },
      {
        type: 'doc',
        content: [{
          type: 'table',
          content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/table' }] }] }] }],
        }],
      },
    ],
  ];

  const stripIds = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripIds);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'id') continue;
      out[k] = stripIds(v);
    }
    return out;
  };

  for (const [label, emptyContent, slashContent] of contexts) {
    const toolbarEditor = createHistoryEditor(emptyContent);
    const slashEditor = createHistoryEditor(slashContent);
    try {
      const slRange = findSlashRange(slashEditor, '/table');
      toolbarEditor.commands.setTextSelection(slRange.from);
      (toolbarEditor.chain() as any).focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();

      slashEditor.commands.setTextSelection(slRange.to);
      tableCmd.run({ editor: slashEditor, range: slRange, surface: 'document' });

      assert.deepEqual(stripIds(slashEditor.getJSON()), stripIds(toolbarEditor.getJSON()), `/table matches toolbar inside ${label}`);
      assert.equal(
        slashEditor.state.selection.$from.node(slashEditor.state.selection.$from.depth - 1).type.name,
        toolbarEditor.state.selection.$from.node(toolbarEditor.state.selection.$from.depth - 1).type.name,
        `cursor cell matches toolbar inside ${label}`,
      );
    } finally {
      toolbarEditor.destroy();
      slashEditor.destroy();
    }
  }
});
