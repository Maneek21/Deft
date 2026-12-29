import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { getExtensionField, getSchema, type AnyExtension, type Extensions } from '@tiptap/core';
import { CodeBlock as PlainCodeBlock } from '@tiptap/extension-code-block';
import Link from '@tiptap/extension-link';
import { StarterKitWithOwnClasses, withOwnLinkClass } from '@deft/doc-schema/own-classes';
import type { DOMOutputSpec } from '@tiptap/pm/model';
import { CodeBlock } from './blocks/code-block';
import { createBaseExtensions } from './shared-config';
import { taskDescriptionExtensions, taskDescriptionPreview } from './task-description';

// A DOM: happy-dom, which @deft/doc-schema already depends on (as suggestion-preview.test.ts does).
const docSchema = createRequire(createRequire(import.meta.url).resolve('@deft/doc-schema/own-classes'));

// As the four places build their editors; the last value is the class a link without one gets.
const editors: Record<string, [Extensions, string | null]> = {
  'task description': [taskDescriptionExtensions(), null],
  'task comment': [[...createBaseExtensions({ surface: 'task-comment', disable: ['heading', 'codeBlock'] }), CodeBlock], null],
  'message box': [[...createBaseExtensions({ surface: 'chat', disable: ['link', 'codeBlock', 'heading'] }),
    withOwnLinkClass(Link.configure({ openOnClick: false, HTMLAttributes: { class: 'deft-link' } })), CodeBlock], 'deft-link'],
  'message edit box': [[StarterKitWithOwnClasses.configure({ heading: false, link: false }),
    withOwnLinkClass(Link.configure({ openOnClick: false }))], null],
};

for (const [name, [extensions, without]] of Object.entries(editors)) {
  test(`${name}: a link and a code block are drawn with the app's classes only`, () => {
    const schema = getSchema(extensions);
    const link = (attrs: Record<string, unknown>) => {
      const mark = schema.marks.link.create({ href: 'https://example.com/', ...attrs });
      const [, drawn] = schema.marks.link.spec.toDOM!(mark, true) as unknown as [string, Record<string, unknown>];
      assert.equal(drawn.href, 'https://example.com/');
      return drawn.class || null;
    };
    assert.equal(schema.marks.link.spec.attrs?.class.default, without);
    assert.equal(link({}), without);
    assert.equal(link({ class: 'absolute left-0' }), without);
    assert.equal(link({ class: 'deft-link' }), 'deft-link');
    assert.equal(link({ class: 'absolute deft-link left-0' }), 'deft-link');

    const code = (language: string) => {
      const [, , [, inner]] = schema.nodes.codeBlock.spec.toDOM!(schema.nodes.codeBlock.create({ language })) as unknown as
        [string, unknown, [string, Record<string, unknown>]];
      return inner.class;
    };
    assert.equal(code('ts'), 'language-ts');
    assert.equal(code('ts absolute left-0'), 'language-ts');
  });
}

test('a code block keeps one set of plugins: the plain block\'s, and one that fetches the colours', () => {
  const plugins = (extension: AnyExtension) => getExtensionField<() => unknown[]>(extension, 'addProseMirrorPlugins', {
    name: extension.name, options: extension.options, storage: extension.storage,
  } as never)().length;
  assert.equal(plugins(CodeBlock), plugins(PlainCodeBlock.configure(CodeBlock.options)) + 1);
});

test('a task description with links stays editable, whatever class its links have', () => {
  const { Window } = docSchema('happy-dom') as { Window: new () => { document: Document; close(): void } };
  const window = new Window();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document });
  try {
    const link = (attributes: string) => `<p>See <a ${attributes}target="_blank" rel="noopener noreferrer nofollow" href="https://example.com/">the brief</a></p>`;
    for (const attributes of ['', 'class="deft-link" ', 'class="absolute left-0" ']) {
      assert.equal(taskDescriptionPreview(link(attributes)), null, attributes);
    }
    // The comparison still notices what the editor would lose.
    assert.notEqual(taskDescriptionPreview('<p>Text</p><iframe src="https://example.com/"></iframe>'), null);
  } finally {
    if (before) Object.defineProperty(globalThis, 'document', before); else Reflect.deleteProperty(globalThis, 'document');
    window.close();
  }
});
