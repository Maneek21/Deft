import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { getSchema, type Extensions } from '@tiptap/core';
import type { DOMOutputSpec } from '@tiptap/pm/model';
import { CodeBlock } from './blocks/code-block';
import { createBaseExtensions } from './shared-config';
import { taskDescriptionExtensions, taskDescriptionPreview } from './task-description';

// A DOM: happy-dom, which @deft/doc-schema already depends on (as suggestion-preview.test.ts does).
const docSchema = createRequire(createRequire(import.meta.url).resolve('@deft/doc-schema/own-classes'));

const editors: Record<string, Extensions> = {
  'task description': taskDescriptionExtensions(),
  'task comment': createBaseExtensions({ surface: 'task-comment' }),
  chat: [...createBaseExtensions({ surface: 'chat', disable: ['codeBlock'] }), CodeBlock],
};

for (const [name, extensions] of Object.entries(editors)) {
  test(`${name}: a link and a code block are drawn with the app's classes only`, () => {
    const schema = getSchema(extensions);
    const link = schema.marks.link.create({ href: 'https://example.com/', class: 'absolute left-0' });
    const [tag, attributes] = schema.marks.link.spec.toDOM!(link, true) as unknown as [string, Record<string, unknown>];
    assert.equal(tag, 'a');
    assert.equal(attributes.href, 'https://example.com/');
    assert.ok(!String(attributes.class ?? '').includes('absolute'), String(attributes.class));

    const drawn = (language: string) => {
      const [, block, [, inner]] = schema.nodes.codeBlock.spec.toDOM!(schema.nodes.codeBlock.create({ language })) as unknown as
        [string, Record<string, unknown>, [string, Record<string, unknown>, DOMOutputSpec]];
      return [block.class, inner.class ?? null];
    };
    assert.deepEqual(drawn('ts'), ['deft-code-block', 'language-ts']);
    assert.deepEqual(drawn('ts absolute left-0'), ['deft-code-block', null]);
  });
}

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
