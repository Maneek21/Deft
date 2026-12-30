import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createChainableState,
  Editor,
  getExtensionField,
  type Extensions,
  type InputRule,
  type JSONContent,
} from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { prosemirrorJSONToYDoc, ySyncPluginKey } from '@tiptap/y-tiptap';
import { getDocumentSchema } from '@deft/doc-schema/extensions';
import { CODE_LANGUAGE_OPTIONS, resolveCodeLanguageDisplay } from '@/components/documents/code-block-node';
import { codeColouring } from './blocks/code-colouring';
import {
  createDocumentExtensions,
  createDocumentReadOnlyExtensions,
  safeCodeColouring,
  sanitizeCodeLanguages,
} from './document-extensions';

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

function pluginKeys(editor: Editor): string[] {
  return editor.extensionManager.plugins.map((plugin) => String((plugin as { key?: string }).key ?? ''));
}

function inspectMode(label: string, build: () => { editor: Editor; extensions: Extensions }) {
  test(`${label}: registers one codeBlock node, one lazy colouring plugin, and StarterKit defaults`, () => {
    const { editor } = build();
    try {
      const codeBlocks = editor.extensionManager.extensions.filter((extension) => extension.name === 'codeBlock');
      assert.equal(codeBlocks.length, 1);

      const codeBlock = codeBlocks[0]!;
      assert.equal(codeBlock.options.defaultLanguage, null);
      assert.deepEqual(codeBlock.options.HTMLAttributes, {});
      assert.equal(codeBlock.options.languageClassPrefix, 'language-');
      assert.equal(editor.schema.nodes.codeBlock!.spec.attrs?.language?.default, null);

      const keys = pluginKeys(editor);
      assert.equal(keys.filter((key) => key.startsWith('codeColouringWhenNeeded')).length, 1);
      assert.equal(keys.filter((key) => key.startsWith('codeBlockVSCodeHandler')).length, 1);

      const renderCode = (language: string | null) => {
        const node = editor.schema.nodes.codeBlock!.create({ language });
        return editor.schema.nodes.codeBlock!.spec.toDOM!(node) as unknown as [
          string,
          Record<string, unknown>,
          [string, Record<string, unknown>, number],
        ];
      };

      const [plainPre, plainPreAttrs, [, plainCodeAttrs]] = renderCode(null);
      assert.equal(plainPre, 'pre');
      assert.equal(plainPreAttrs.class, undefined);
      assert.equal(plainCodeAttrs.class, undefined);

      assert.equal(renderCode('   ')[2][1].class, undefined);
      assert.equal(renderCode('javascript')[2][1].class, 'language-javascript');
      assert.equal(renderCode('ts absolute left-0 fixed')[2][1].class, 'language-ts');
      assert.equal(renderCode('  py\ttext-red-500\nfoo  ')[2][1].class, 'language-py');
    } finally {
      editor.destroy();
    }
  });
}

const SAMPLE_DOC: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Setup guide' }] },
    { type: 'codeBlock', attrs: { id: 'cb-1', language: 'js' }, content: [{ type: 'text', text: 'const team = "Deft";\nreturn 42;' }] },
    { type: 'codeBlock', attrs: { id: 'cb-2', language: 'rust' }, content: [{ type: 'text', text: 'fn main() {}' }] },
  ],
};

inspectMode('live document editor', () => createLiveEditor(SAMPLE_DOC));
inspectMode('read-only document editor', () => createReadOnlyEditor(SAMPLE_DOC));

test('code language display maps canonical keys, common aliases, and neutral Other without losing unknown values', () => {
  assert.deepEqual(
    CODE_LANGUAGE_OPTIONS.map((option) => [option.value, option.label]),
    [
      ['', 'Auto'],
      ['plaintext', 'Plain text'],
      ['javascript', 'JavaScript'],
      ['typescript', 'TypeScript'],
      ['python', 'Python'],
      ['json', 'JSON'],
      ['bash', 'Bash'],
      ['sql', 'SQL'],
      ['css', 'CSS'],
      ['xml', 'XML'],
    ],
  );

  for (const empty of [null, undefined, '', '   ']) {
    assert.deepEqual(resolveCodeLanguageDisplay(empty), { value: '', label: 'Auto', token: '', isOther: false });
  }
  for (const nonString of [42, {}, ['js'], true, false]) {
    assert.deepEqual(resolveCodeLanguageDisplay(nonString), { value: null, label: 'Other', token: '', isOther: true });
  }

  const aliasCases: Array<[string, string, string, string]> = [
    ['javascript', 'javascript', 'JavaScript', 'javascript'],
    ['js', 'javascript', 'JavaScript', 'js'],
    ['jsx', 'javascript', 'JavaScript', 'jsx'],
    ['mjs', 'javascript', 'JavaScript', 'mjs'],
    ['cjs', 'javascript', 'JavaScript', 'cjs'],
    ['JS fixed inset-0', 'javascript', 'JavaScript', 'JS'],
    ['typescript', 'typescript', 'TypeScript', 'typescript'],
    ['ts', 'typescript', 'TypeScript', 'ts'],
    ['tsx', 'typescript', 'TypeScript', 'tsx'],
    ['mts', 'typescript', 'TypeScript', 'mts'],
    ['cts', 'typescript', 'TypeScript', 'cts'],
    ['py', 'python', 'Python', 'py'],
    ['sh', 'bash', 'Bash', 'sh'],
    ['shell', 'bash', 'Bash', 'shell'],
    ['zsh', 'bash', 'Bash', 'zsh'],
    ['html', 'xml', 'XML', 'html'],
    ['svg', 'xml', 'XML', 'svg'],
    ['plaintext', 'plaintext', 'Plain text', 'plaintext'],
    ['json', 'json', 'JSON', 'json'],
    ['sql', 'sql', 'SQL', 'sql'],
    ['css', 'css', 'CSS', 'css'],
  ];
  for (const [raw, value, label, token] of aliasCases) {
    assert.deepEqual(resolveCodeLanguageDisplay(raw), { value, label, token, isOther: false }, raw);
  }

  assert.deepEqual(resolveCodeLanguageDisplay('rust'), { value: null, label: 'Other', token: 'rust', isOther: true });
  assert.deepEqual(resolveCodeLanguageDisplay('cobol absolute left-0'), { value: null, label: 'Other', token: 'cobol', isOther: true });
  assert.deepEqual(resolveCodeLanguageDisplay('constructor'), { value: null, label: 'Other', token: 'constructor', isOther: true });
  assert.deepEqual(resolveCodeLanguageDisplay('__proto__'), { value: null, label: 'Other', token: '__proto__', isOther: true });

  const { editor } = createReadOnlyEditor(SAMPLE_DOC);
  try {
    assert.equal(editor.state.doc.child(1).attrs.language, 'js');
    assert.equal(editor.state.doc.child(2).attrs.language, 'rust');
  } finally {
    editor.destroy();
  }
});

test('fenced code block input rule preserves block id through fence creation and undo', () => {
  for (const [typed, expectedLanguage] of [['```js', 'js'], ['```', null]] as const) {
    const doc: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'blk-fence' }, content: [{ type: 'text', text: typed }] }],
    };
    const { editor } = createLiveEditor(doc);
    try {
      const codeBlock = editor.extensionManager.extensions.find((extension) => extension.name === 'codeBlock')!;
      const rules = getExtensionField<() => InputRule[]>(codeBlock, 'addInputRules', {
        name: codeBlock.name,
        options: codeBlock.options,
        storage: codeBlock.storage,
        editor,
        type: editor.schema.nodes.codeBlock!,
      })();
      const backtickRule = rules.find((rule) => rule.find instanceof RegExp && rule.find.test(`${typed} `));
      assert.ok(backtickRule, 'backtick fence input rule is registered');

      const state = EditorState.create({
        doc: editor.schema.nodeFromJSON(doc),
        plugins: [...editor.extensionManager.plugins, history()],
      });
      const tr = state.tr;
      const chainable = createChainableState({ state, transaction: tr });
      const match = `${typed} `.match(backtickRule.find as RegExp)!;
      const range = { from: 1, to: 1 + typed.length };

      backtickRule.handler({
        state: chainable,
        range,
        match,
        commands: {} as never,
        chain: {} as never,
        can: {} as never,
      });
      assert.ok(tr.docChanged, 'fence rule modifies the document');

      const fenced = state.apply(tr);
      assert.equal(fenced.doc.firstChild!.type.name, 'codeBlock');
      assert.equal(fenced.doc.firstChild!.attrs.id, 'blk-fence');
      assert.equal(fenced.doc.firstChild!.attrs.language ?? null, expectedLanguage);

      let undone: EditorState | null = null;
      assert.ok(undo(fenced, (undoTr) => {
        undoTr.setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: true });
        undone = fenced.apply(undoTr);
      }));
      assert.ok(undone);
      assert.equal((undone as EditorState).doc.firstChild!.type.name, 'paragraph');
      assert.equal((undone as EditorState).doc.firstChild!.attrs.id, 'blk-fence');
      assert.equal((undone as EditorState).doc.firstChild!.textContent, typed);
    } finally {
      editor.destroy();
    }
  }
});

test('opening and navigating a document ending in code blocks performs zero mutations in live and read-only modes', () => {
  const { editor: live, ydoc } = createLiveEditor(SAMPLE_DOC);
  let yjsUpdates = 0;
  ydoc.on('update', () => { yjsUpdates += 1; });
  try {
    const state = EditorState.create({
      doc: live.schema.nodeFromJSON(SAMPLE_DOC),
      plugins: live.extensionManager.plugins,
    });
    const moved = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
    assert.ok(moved.doc.eq(state.doc));
    assert.equal(moved.doc.childCount, 3);
    assert.equal(moved.doc.child(1).attrs.language, 'js');
    assert.equal(moved.doc.child(2).attrs.language, 'rust');
    assert.equal(yjsUpdates, 0);
  } finally {
    live.destroy();
  }

  const { editor: ro } = createReadOnlyEditor(SAMPLE_DOC);
  try {
    assert.equal(ro.extensionManager.extensions.some((extension) => extension.name === 'trailingNode'), false);
    ro.commands.setContent(SAMPLE_DOC);
    assert.equal(ro.state.doc.childCount, 3);
    assert.equal(ro.state.doc.lastChild!.type.name, 'codeBlock');
    assert.equal(ro.state.doc.child(1).attrs.id, 'cb-1');
    assert.equal(ro.state.doc.child(1).attrs.language, 'js');
    assert.equal(ro.state.doc.child(2).attrs.id, 'cb-2');
    assert.equal(ro.state.doc.child(2).attrs.language, 'rust');
    const uniqueId = ro.extensionManager.extensions.find((extension) => extension.name === 'uniqueID')!;
    assert.equal(uniqueId.options.updateDocument, false);
  } finally {
    ro.destroy();
  }
});

test('safeCodeColouring guards non-string language attributes without mutating the doc or breaking sibling highlights', () => {
  const schema = getDocumentSchema();
  const cleanDoc = schema.nodeFromJSON(SAMPLE_DOC);
  assert.equal(sanitizeCodeLanguages(cleanDoc, 'codeBlock'), cleanDoc, 'fast-path returns untouched doc');

  const mixedJson: JSONContent = {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-num', language: 42 as unknown as string }, content: [{ type: 'text', text: 'const x = 1;' }] },
      { type: 'codeBlock', attrs: { id: 'cb-obj', language: {} as unknown as string }, content: [{ type: 'text', text: 'plain' }] },
      { type: 'codeBlock', attrs: { id: 'cb-arr', language: ['js'] as unknown as string }, content: [{ type: 'text', text: 'plain' }] },
      { type: 'codeBlock', attrs: { id: 'cb-js', language: 'javascript' }, content: [{ type: 'text', text: 'const team = "Deft";' }] },
    ],
  };
  const mixedDoc = schema.nodeFromJSON(mixedJson);
  const sanitized = sanitizeCodeLanguages(mixedDoc, 'codeBlock');
  assert.notEqual(sanitized, mixedDoc);
  assert.equal(sanitized.nodeSize, mixedDoc.nodeSize);
  assert.equal(sanitized.child(0).attrs.language, null);
  assert.equal(sanitized.child(1).attrs.language, null);
  assert.equal(sanitized.child(2).attrs.language, null);
  assert.equal(sanitized.child(3).attrs.language, 'javascript');
  assert.equal(mixedDoc.child(0).attrs.language, 42, 'original doc stays untouched');

  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: mixedDoc, plugins: [plugin] });
  assert.equal(state.doc.child(0).attrs.language, 42);
  const jsStart = state.doc.child(0).nodeSize + state.doc.child(1).nodeSize + state.doc.child(2).nodeSize;
  const jsDecos = plugin.getState(state).find(jsStart, jsStart + state.doc.child(3).nodeSize);
  assert.ok(jsDecos.some((d: { type: { attrs?: { class?: string } } }) => d.type.attrs?.class === 'hljs-keyword'));
  assert.ok(jsDecos.some((d: { type: { attrs?: { class?: string } } }) => d.type.attrs?.class === 'hljs-string'));

  const edited = state.apply(state.tr.insertText(' return 7;', state.doc.content.size - 1));
  assert.equal(edited.doc.child(0).attrs.language, 42);
  const updatedDecos = plugin.getState(edited).find(jsStart, edited.doc.content.size);
  assert.ok(
    updatedDecos.some((d: { from: number; to: number; type: { attrs?: { class?: string } } }) =>
      d.type.attrs?.class === 'hljs-keyword' && edited.doc.textBetween(d.from, d.to) === 'return'),
  );
});
