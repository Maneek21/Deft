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

function makeJsLines(count: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(`const n${i} = ${i}; // line ${i}`);
  }
  return lines.join('\n');
}

type InlineDeco = {
  from: number;
  to: number;
  type: { attrs?: { class?: string } };
};

test('unchanged sibling code block keeps mapped decorations without re-highlighting on unrelated edits', () => {
  const schema = getDocumentSchema();
  const docJson: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Intro' }] },
      { type: 'codeBlock', attrs: { id: 'cb-a', language: 'javascript' }, content: [{ type: 'text', text: 'const a = 1;' }] },
      { type: 'codeBlock', attrs: { id: 'cb-b', language: 'javascript' }, content: [{ type: 'text', text: 'const b = "keep";' }] },
    ],
  };
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: schema.nodeFromJSON(docJson), plugins: [plugin] });

  const bStart0 = state.doc.child(0).nodeSize + state.doc.child(1).nodeSize;
  const bEnd0 = bStart0 + state.doc.child(2).nodeSize;
  const beforeB = plugin.getState(state).find(bStart0, bEnd0) as InlineDeco[];
  assert.ok(beforeB.length >= 2);

  // Edit the leading paragraph: sibling code block B shifts by +6 and keeps exact decoration instances.
  const paraDelta = 'Hello ';
  const afterPara = state.apply(state.tr.insertText(paraDelta, 1));
  const bStart1 = afterPara.doc.child(0).nodeSize + afterPara.doc.child(1).nodeSize;
  const bEnd1 = bStart1 + afterPara.doc.child(2).nodeSize;
  const afterParaB = plugin.getState(afterPara).find(bStart1, bEnd1) as InlineDeco[];
  assert.equal(afterParaB.length, beforeB.length);
  for (let i = 0; i < beforeB.length; i += 1) {
    assert.equal(afterParaB[i]!.from, beforeB[i]!.from + paraDelta.length);
    assert.equal(afterParaB[i]!.to, beforeB[i]!.to + paraDelta.length);
    assert.equal(afterParaB[i]!.type, beforeB[i]!.type);
  }

  // Edit sibling code block A: block A updates while block B still keeps exact mapped decoration instances.
  const aDelta = ' return 2;';
  const aInsertPos = afterPara.doc.child(0).nodeSize + afterPara.doc.child(1).nodeSize - 1;
  const afterA = afterPara.apply(afterPara.tr.insertText(aDelta, aInsertPos));
  const bStart2 = afterA.doc.child(0).nodeSize + afterA.doc.child(1).nodeSize;
  const bEnd2 = bStart2 + afterA.doc.child(2).nodeSize;
  const afterAB = plugin.getState(afterA).find(bStart2, bEnd2) as InlineDeco[];
  assert.equal(afterAB.length, beforeB.length);
  for (let i = 0; i < beforeB.length; i += 1) {
    assert.equal(afterAB[i]!.from, afterParaB[i]!.from + aDelta.length);
    assert.equal(afterAB[i]!.type, beforeB[i]!.type);
  }
  const aDecos = plugin.getState(afterA).find(afterA.doc.child(0).nodeSize, bStart2) as InlineDeco[];
  assert.ok(
    aDecos.some((d) => d.type.attrs?.class === 'hljs-keyword' && afterA.doc.textBetween(d.from, d.to) === 'return'),
  );
});

test('deferred tier defers text edits until catch-up flush without undo steps and re-highlights immediately on language change', () => {
  const schema = getDocumentSchema();
  const docJson: JSONContent = {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-sib', language: 'javascript' }, content: [{ type: 'text', text: 'const sib = 1;' }] },
      { type: 'codeBlock', attrs: { id: 'cb-tier2', language: 'javascript' }, content: [{ type: 'text', text: makeJsLines(300) }] },
    ],
  };
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: schema.nodeFromJSON(docJson), plugins: [plugin, history()] });

  const tier2Start = state.doc.child(0).nodeSize;
  const sibBefore = plugin.getState(state).find(0, tier2Start) as InlineDeco[];
  const initTier2Decos = plugin.getState(state).find(tier2Start, state.doc.content.size) as InlineDeco[];
  assert.ok(initTier2Decos.some((d) => d.type.attrs?.class === 'hljs-keyword'));

  // Typing inside the Tier 2 block defers highlighting without touching sibling block decorations.
  const edited = state.apply(state.tr.insertText('let fresh = 9;\n', tier2Start + 1));
  const duringTyping = plugin.getState(edited).find(tier2Start, edited.doc.content.size) as InlineDeco[];
  assert.equal(duringTyping.length, 0);
  const sibDuring = plugin.getState(edited).find(0, tier2Start) as InlineDeco[];
  assert.equal(sibDuring.length, sibBefore.length);
  assert.equal(sibDuring[0]!.type, sibBefore[0]!.type);

  // Non-doc-changing catch-up flush restores colours without adding an undo history step.
  const flushTr = edited.tr
    .setMeta(plugin.spec.key!, true)
    .setMeta('addToHistory', false);
  const flushed = edited.apply(flushTr);
  const flushedDecos = plugin.getState(flushed).find(tier2Start, flushed.doc.content.size) as InlineDeco[];
  assert.ok(
    flushedDecos.some((d) => d.type.attrs?.class === 'hljs-keyword' && flushed.doc.textBetween(d.from, d.to) === 'let'),
  );

  let undone: EditorState | null = null;
  assert.equal(
    undo(flushed, (undoTr) => {
      undone = flushed.apply(undoTr);
    }),
    true,
  );
  assert.ok(undone);
  assert.equal((undone as EditorState).doc.child(1).textContent.startsWith('const n0'), true);
  assert.equal(undo(undone as EditorState), false);

  // Changing language attribute on a Tier 2 block re-highlights immediately without waiting for flush.
  const toPlain = flushed.apply(
    flushed.tr.setNodeMarkup(tier2Start, undefined, { ...flushed.doc.child(1).attrs, language: 'plaintext' }),
  );
  assert.equal(plugin.getState(toPlain).find(tier2Start, toPlain.doc.content.size).length, 0);

  const backToJs = toPlain.apply(
    toPlain.tr.setNodeMarkup(tier2Start, undefined, { ...toPlain.doc.child(1).attrs, language: 'javascript' }),
  );
  const restored = plugin.getState(backToJs).find(tier2Start, backToJs.doc.content.size) as InlineDeco[];
  assert.ok(restored.some((d) => d.type.attrs?.class === 'hljs-keyword'));
});

test('tier 3 hard cap stays uncoloured, drops decorations when growing past cap, and restores when shrinking below cap', () => {
  const schema = getDocumentSchema();
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');

  // Starts uncoloured above the line cap.
  const hugeDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-huge', language: 'javascript' }, content: [{ type: 'text', text: makeJsLines(2100) }] },
    ],
  });
  const hugeState = EditorState.create({ doc: hugeDoc, plugins: [plugin] });
  assert.equal(plugin.getState(hugeState).find().length, 0);

  // Small block starts coloured, drops decorations when growing past the cap, and restores when shrinking back.
  const smallDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-grow', language: 'javascript' }, content: [{ type: 'text', text: makeJsLines(10) }] },
    ],
  });
  const smallState = EditorState.create({ doc: smallDoc, plugins: [plugin] });
  assert.ok(plugin.getState(smallState).find().length > 0);

  const grown = smallState.apply(
    smallState.tr.insertText(`\n${makeJsLines(2100)}`, smallState.doc.content.size - 1),
  );
  assert.equal(plugin.getState(grown).find().length, 0);

  // Shrink back to Tier 1: decorations restore immediately.
  const shrunkSmall = grown.apply(
    grown.tr.replaceWith(1, grown.doc.content.size - 1, schema.text(makeJsLines(10))),
  );
  const restoredSmall = plugin.getState(shrunkSmall).find() as InlineDeco[];
  assert.ok(restoredSmall.some((d) => d.type.attrs?.class === 'hljs-keyword'));

  // Shrink from Tier 3 to Tier 2 and flush: decorations restore on catch-up.
  const shrunkMedium = grown.apply(
    grown.tr.replaceWith(1, grown.doc.content.size - 1, schema.text(makeJsLines(300))),
  );
  const flushedMedium = shrunkMedium.apply(
    shrunkMedium.tr.setMeta(plugin.spec.key!, true).setMeta('addToHistory', false),
  );
  const restoredMedium = plugin.getState(flushedMedium).find() as InlineDeco[];
  assert.ok(restoredMedium.some((d) => d.type.attrs?.class === 'hljs-keyword'));
});

test('converting a code block to a paragraph or deleting it leaks zero hljs decorations', () => {
  const schema = getDocumentSchema();
  const docJson: JSONContent = {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-1', language: 'javascript' }, content: [{ type: 'text', text: 'const first = "one";' }] },
      { type: 'codeBlock', attrs: { id: 'cb-2', language: 'javascript' }, content: [{ type: 'text', text: 'const second = "two";' }] },
    ],
  };
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: schema.nodeFromJSON(docJson), plugins: [plugin] });

  const firstSize = state.doc.child(0).nodeSize;
  const secondBefore = plugin.getState(state).find(firstSize, state.doc.content.size) as InlineDeco[];
  assert.ok(plugin.getState(state).find(0, firstSize).length > 0);
  assert.ok(secondBefore.length > 0);

  // Convert first code block to a paragraph.
  const converted = state.apply(state.tr.setBlockType(1, firstSize - 1, schema.nodes.paragraph!));
  const newFirstSize = converted.doc.child(0).nodeSize;
  assert.equal(converted.doc.child(0).type.name, 'paragraph');
  assert.equal(plugin.getState(converted).find(0, newFirstSize).length, 0);

  const secondAfterConvert = plugin.getState(converted).find(newFirstSize, converted.doc.content.size) as InlineDeco[];
  assert.equal(secondAfterConvert.length, secondBefore.length);
  assert.equal(secondAfterConvert[0]!.type, secondBefore[0]!.type);

  // Delete the remaining code block completely.
  const deleted = converted.apply(converted.tr.delete(newFirstSize, converted.doc.content.size));
  assert.equal(plugin.getState(deleted).find().length, 0);
});

test('applying the same deferred flush transaction twice to the same pending state is pure and deterministic', () => {
  const schema = getDocumentSchema();
  const docJson: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'codeBlock',
        attrs: { id: 'cb-tier2', language: 'javascript' },
        content: [{ type: 'text', text: makeJsLines(300) }],
      },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-bad-tier2', language: 42 as unknown as string },
        content: [{ type: 'text', text: makeJsLines(300) }],
      },
    ],
  };
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: schema.nodeFromJSON(docJson), plugins: [plugin] });

  const firstEdited = state.apply(state.tr.insertText('let pureCheck = 1;\n', 1));
  const secondPos = firstEdited.doc.child(0).nodeSize;
  const bothPending = firstEdited.apply(
    firstEdited.tr.insertText('let badLangPending = 2;\n', secondPos + 1),
  );
  assert.equal(plugin.getState(bothPending).find().length, 0);

  const flushTrA = bothPending.tr
    .setMeta(plugin.spec.key!, true)
    .setMeta('addToHistory', false);
  const flushTrB = bothPending.tr
    .setMeta(plugin.spec.key!, true)
    .setMeta('addToHistory', false);

  const flushedA = bothPending.apply(flushTrA);
  const flushedB = bothPending.apply(flushTrB);

  const decosA = (plugin.getState(flushedA).find() as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  const decosB = (plugin.getState(flushedB).find() as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));

  assert.ok(decosA.length > 0);
  assert.deepEqual(decosB, decosA);
  assert.ok(
    decosB.some((d) => d.className === 'hljs-keyword' && flushedB.doc.textBetween(d.from, d.to) === 'let'),
  );
  const secondBlockDecosA = (plugin.getState(flushedA).find(secondPos, flushedA.doc.content.size) as InlineDeco[]).map(
    (d) => ({
      from: d.from,
      to: d.to,
      className: d.type.attrs?.class ?? '',
    }),
  );
  const secondBlockDecosB = (plugin.getState(flushedB).find(secondPos, flushedB.doc.content.size) as InlineDeco[]).map(
    (d) => ({
      from: d.from,
      to: d.to,
      className: d.type.attrs?.class ?? '',
    }),
  );
  assert.ok(secondBlockDecosA.length > 0);
  assert.deepEqual(secondBlockDecosB, secondBlockDecosA);
  assert.ok(secondBlockDecosB.some((d) => d.from < secondPos + 26));
});

test('replacing a code block content with identical text preserves syntax highlight decorations', () => {
  const schema = getDocumentSchema();
  const smallText = 'const team = "Deft";\nreturn 42;';
  const mediumText = makeJsLines(300);
  const docJson: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'codeBlock',
        attrs: { id: 'cb-sync', language: 'javascript' },
        content: [{ type: 'text', text: smallText }],
      },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-deferred', language: 'javascript' },
        content: [{ type: 'text', text: mediumText }],
      },
    ],
  };
  const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
  const state = EditorState.create({ doc: schema.nodeFromJSON(docJson), plugins: [plugin] });

  const syncNodeSize = state.doc.child(0).nodeSize;
  const syncBefore = (plugin.getState(state).find(0, syncNodeSize) as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  const deferredBefore = (plugin.getState(state).find(syncNodeSize, state.doc.content.size) as InlineDeco[]).map(
    (d) => ({
      from: d.from,
      to: d.to,
      className: d.type.attrs?.class ?? '',
    }),
  );
  assert.ok(syncBefore.length >= 4);
  assert.ok(deferredBefore.length > 0);

  // Full content replacement with identical text on a sync block.
  const fullSameSync = state.apply(
    state.tr.replaceWith(1, syncNodeSize - 1, schema.text(smallText)),
  );
  const syncAfterFull = (plugin.getState(fullSameSync).find(0, syncNodeSize) as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  assert.deepEqual(syncAfterFull, syncBefore);

  // Partial token replacement with identical text on a sync block.
  const partialSameSync = fullSameSync.apply(
    fullSameSync.tr.replaceWith(1, 6, schema.text('const')),
  );
  const syncAfterPartial = (plugin.getState(partialSameSync).find(0, syncNodeSize) as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  assert.deepEqual(syncAfterPartial, syncBefore);

  // Full content replacement with identical text on an already-highlighted deferred block restores immediately.
  const fullSameDeferred = partialSameSync.apply(
    partialSameSync.tr.replaceWith(syncNodeSize + 1, partialSameSync.doc.content.size - 1, schema.text(mediumText)),
  );
  const deferredAfterFull = (
    plugin.getState(fullSameDeferred).find(syncNodeSize, fullSameDeferred.doc.content.size) as InlineDeco[]
  ).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  assert.deepEqual(deferredAfterFull, deferredBefore);

  // Whole-node replacement with an equal code block preserves decorations.
  const replacedNode = fullSameDeferred.apply(
    fullSameDeferred.tr.replaceWith(
      0,
      syncNodeSize,
      schema.nodes.codeBlock!.create({ id: 'cb-sync', language: 'javascript' }, schema.text(smallText)),
    ),
  );
  const syncAfterNodeReplace = (plugin.getState(replacedNode).find(0, syncNodeSize) as InlineDeco[]).map((d) => ({
    from: d.from,
    to: d.to,
    className: d.type.attrs?.class ?? '',
  }));
  assert.deepEqual(syncAfterNodeReplace, syncBefore);
});

test('typing in a paragraph or sibling block does not rescan an unchanged oversized or malformed-language sibling block', () => {
  const schema = getDocumentSchema();
  const hugeLines = makeJsLines(5000);
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { id: 'p-lead' }, content: [{ type: 'text', text: 'Intro' }] },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-huge-bad', language: 42 as unknown as string },
        content: [{ type: 'text', text: hugeLines }],
      },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-huge-ok', language: 'javascript' },
        content: [{ type: 'text', text: hugeLines }],
      },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-tier2', language: 'javascript' },
        content: [{ type: 'text', text: makeJsLines(300) }],
      },
    ],
  });

  const hugeBadContent = doc.child(1).content;
  const hugeOkContent = doc.child(2).content;
  let hugeBadScans = 0;
  let hugeOkScans = 0;
  const origBadTextBetween = hugeBadContent.textBetween.bind(hugeBadContent);
  const origOkTextBetween = hugeOkContent.textBetween.bind(hugeOkContent);

  hugeBadContent.textBetween = (...args: Parameters<typeof origBadTextBetween>) => {
    hugeBadScans += 1;
    return origBadTextBetween(...args);
  };
  hugeOkContent.textBetween = (...args: Parameters<typeof origOkTextBetween>) => {
    hugeOkScans += 1;
    return origOkTextBetween(...args);
  };

  try {
    const plugin = safeCodeColouring(codeColouring('codeBlock', null), 'codeBlock');
    const state = EditorState.create({ doc, plugins: [plugin] });
    assert.ok(hugeBadScans >= 1, 'initial classification scanned the oversized malformed block once');
    assert.ok(hugeOkScans >= 1, 'initial classification scanned the oversized valid block once');

    hugeBadScans = 0;
    hugeOkScans = 0;

    // 1. Typing in the leading paragraph must not rescan either 5,000-line sibling block.
    const afterPara1 = state.apply(state.tr.insertText('abc', 1));
    assert.equal(hugeBadScans, 0);
    assert.equal(hugeOkScans, 0);

    // 2. Typing in the Tier 2 sibling block marks it pending without rescanning oversized siblings.
    const tier2Start1 =
      afterPara1.doc.child(0).nodeSize + afterPara1.doc.child(1).nodeSize + afterPara1.doc.child(2).nodeSize;
    const afterTier2Edit1 = afterPara1.apply(afterPara1.tr.insertText('let pendingOne = 1;\n', tier2Start1 + 1));
    assert.equal(hugeBadScans, 0);
    assert.equal(hugeOkScans, 0);

    // 3. Typing in the paragraph while Tier 2 is pending must not rescan oversized siblings.
    const afterPara2 = afterTier2Edit1.apply(afterTier2Edit1.tr.insertText('def', 1));
    assert.equal(hugeBadScans, 0);
    assert.equal(hugeOkScans, 0);

    // 4. Additional typing in the pending Tier 2 sibling must not rescan oversized siblings.
    const tier2Start2 =
      afterPara2.doc.child(0).nodeSize + afterPara2.doc.child(1).nodeSize + afterPara2.doc.child(2).nodeSize;
    const afterTier2Edit2 = afterPara2.apply(afterPara2.tr.insertText('const pendingTwo = 2;\n', tier2Start2 + 1));
    assert.equal(hugeBadScans, 0);
    assert.equal(hugeOkScans, 0);

    // 5. Catch-up flush highlights only the pending Tier 2 block without rescanning oversized siblings.
    const flushed = afterTier2Edit2.apply(
      afterTier2Edit2.tr.setMeta(plugin.spec.key!, true).setMeta('addToHistory', false),
    );
    assert.equal(hugeBadScans, 0);
    assert.equal(hugeOkScans, 0);
    assert.equal(flushed.doc.child(1).attrs.language, 42);

    const flushedTier2Decos = plugin.getState(flushed).find(tier2Start2, flushed.doc.content.size) as InlineDeco[];
    assert.ok(
      flushedTier2Decos.some(
        (d) => d.type.attrs?.class === 'hljs-keyword' && flushed.doc.textBetween(d.from, d.to) === 'const',
      ),
    );
  } finally {
    hugeBadContent.textBetween = origBadTextBetween;
    hugeOkContent.textBetween = origOkTextBetween;
  }
});
