import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DOMOutputSpec, Mark, Node } from '@tiptap/pm/model';
import { getDocumentSchema } from '../src/extensions.js';
import { htmlToJson, jsonToHtml } from '../src/index.js';

const paragraph = (attrs: Record<string, unknown>) => ({
  type: 'paragraph', content: [{ type: 'text', text: 'Brief', marks: [{ type: 'link', attrs: { href: 'https://example.com/', ...attrs } }] }],
});
const code = (language: unknown) => ({ type: 'codeBlock', attrs: { language }, content: [{ type: 'text', text: 'a' }] });

test('a link is drawn with the app\'s own class or none, and the stored link keeps what it has', () => {
  const schema = getDocumentSchema();
  const stored = paragraph({ class: 'absolute left-0 top-0' });
  assert.doesNotMatch(jsonToHtml(stored), /class=/);
  assert.match(jsonToHtml(paragraph({ class: 'left-0 deft-link' })), /class="deft-link"/);
  assert.match(jsonToHtml(stored), /href="https:\/\/example\.com\/"/);
  assert.equal(schema.nodeFromJSON(stored).firstChild?.marks[0].attrs.class, 'absolute left-0 top-0');

  for (const [written, kept] of [['absolute left-0', null], ['extra deft-link', 'deft-link']] as const) {
    const imported = htmlToJson(`<p><a class="${written}" href="https://example.com/">Brief</a></p>`).json;
    assert.equal(imported.content?.[0].content?.[0].marks?.[0].attrs?.class, kept);
  }
});

test('a code block is drawn with the first word of its language', () => {
  for (const language of ['ts', 'c++', 'c#', 'objective-c', 'foo:bar', 'x'.repeat(41)]) {
    assert.ok(jsonToHtml(code(language)).includes(`class="language-${language}"`), language);
  }
  for (const language of ['ts absolute left-0', 'ts\tabsolute', ' ts absolute', 'ts title="a"']) {
    assert.ok(jsonToHtml(code(language)).includes('<code class="language-ts">'), language);
  }
  for (const language of ['', ' ', null, ['ts absolute']]) {
    assert.doesNotMatch(jsonToHtml(code(language)), /class=/, String(language));
  }
});

test('no attribute of any node or mark reaches a class or a style', () => {
  const schema = getDocumentSchema();
  const probe = 'zz absolute left-0';
  const seen = (spec: DOMOutputSpec): string[] => Array.isArray(spec)
    ? spec.flatMap(part => Array.isArray(part) ? seen(part as DOMOutputSpec)
      : part && typeof part === 'object' ? [String((part as Record<string, unknown>).class ?? ''), String((part as Record<string, unknown>).style ?? '')] : [])
    : [];
  let checked = 0;
  for (const type of [...Object.values(schema.nodes), ...Object.values(schema.marks)]) {
    const draw = type.spec.toDOM as ((item: Node | Mark, inline: boolean) => DOMOutputSpec) | undefined;
    if (!draw) continue;
    for (const name of Object.keys(type.spec.attrs ?? {})) {
      const item = type.create({ [name]: probe } as never);
      for (const value of seen(draw(item, true))) assert.ok(!value.includes('absolute'), `${type.name}.${name}: ${value}`);
      checked += 1;
    }
  }
  assert.ok(checked > 20, `${checked} attributes`);
});
