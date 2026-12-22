import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText, isTypeArgument } from '../src/rich-text.js';
import { chatTextExamples, generatedChatText, longChatText, repeatedOpenings } from './helpers/chat-text-fixtures.js';
import { frozenHtmlToText } from './helpers/frozen-rich-text.js';

test('htmlToText matches the frozen reference on 10,000 generated chat inputs', () => {
  const separators = [
    undefined,
    { inlineSeparator: '-', blockSeparator: '\n' },
    { inlineSeparator: '&amp;', blockSeparator: '' },
  ];
  let sample = 0;
  for (const input of [...chatTextExamples, ...generatedChatText(), longChatText(100_000)]) {
    for (const options of separators) {
      assert.equal(htmlToText(input, options), frozenHtmlToText(input, options), 'sample ' + sample);
    }
    sample += 1;
  }
});

test('htmlToText processes 100,000 characters of formatted chat within two seconds', () => {
  for (const input of [longChatText(100_000), ...repeatedOpenings(40_000)]) {
    const start = performance.now();
    htmlToText(input);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 2_000, 'htmlToText took ' + elapsed.toFixed(2) + ' ms on ' + input.slice(0, 30));
  }
});

test('htmlToText reads repeated unfinished openings in one pass (4x input takes at most 8x scan work)', () => {
  const { indexOf } = String.prototype;
  const measureIndexOfWork = (input: string) => {
    let scanned = 0;
    try {
      String.prototype.indexOf = function (this: string, needle: string, from = 0) {
        const at = indexOf.call(this, needle, from);
        scanned += 1 + Math.max(0, (at < 0 ? this.length : at) - from);
        return at;
      };
      htmlToText(input);
      return scanned;
    } finally {
      String.prototype.indexOf = indexOf;
    }
  };
  for (const piece of ['<@', '<@rory|', '<!--']) {
    const small = measureIndexOfWork(piece.repeat(64));
    const large = measureIndexOfWork(piece.repeat(256));
    assert.ok(large <= 8 * small, `${JSON.stringify(piece)}: scan work grew from ${small} to ${large}`);
  }
});

test('previews preserve nested type arguments without treating unfinished markup as types', () => {
  const preview = (value: string) => htmlToText(value, { keepTypeArguments: true });
  const types = 'Array<string> and Map<K, Set<V>> and Promise<Array<Set<number>>>';
  assert.equal(preview(types), types);
  const pairs = 'Pair<Array<T>, U> and Map<Set<number>, Set<string>>';
  assert.equal(preview(pairs), pairs);
  assert.equal(preview('word<unfinished <strong>formatted</strong>'), 'wordformatted');
  assert.equal(preview('word<unfinished<em>formatted</em>'), 'wordformatted');
  assert.equal(preview('word<unfinished<number>'), 'word');
});

test('lowercase and uppercase HTML tags and tags with attributes stay markup', () => {
  for (const name of ['A', 'BR', 'STRONG', 'sPaN', 'section', 'aside', 'main', 'button', 'iframe', 'object',
    'textarea', 'select', 'dialog', 'video', 'embed', 'svg', 'marquee', 'foo disabled']) {
    assert.equal(isTypeArgument('x', `<${name}>`), false, name);
  }
  const sample = 'First<BR>line<Section>text</Section>end';
  assert.equal(htmlToText(sample, { keepTypeArguments: true, blockSeparator: '\n' }), 'First\nline\ntext\nend');
});

test('preview type lists require a complete outer pair even after a comma', () => {
  const preview = (value: string) => htmlToText(value, { keepTypeArguments: true });
  assert.equal(preview('word<unfinished<number>, bold'), 'word, bold');
  assert.equal(preview('word<unfinished<number>, <em>bold</em>'), 'word, bold');
  const valid = 'Array<string>, Map<K, V>, Promise<void>, Pair<Set<K> , V>, Pair<Array<Set<K>>, Set<V>>';
  assert.equal(preview(valid), valid);
});

test('previews keep complete type lists even when an argument shares an HTML element name', () => {
  const types = [
    'Array<Map<K, V>>', 'Vec<Option<Result<T, E>>>', 'Vec<Option<number>>', 'Array<Object>',
    'Promise<Data>', 'Map<A, B>', 'Pair<B, A>', 'List<Header>', 'Set<Link>', 'Stream<Input>',
    'Stream<Output>', 'Ref<Button>', 'Box<Code>', 'Response<Summary>', 'Cache<Time>',
    'View<Dialog>', 'List<Source>', 'Pair<Array<A>, V>', 'Pair<Set<K>, A>',
  ];
  const preview = (value: string) => htmlToText(value, { keepTypeArguments: true, blockSeparator: '\n' });
  assert.deepEqual(types.map(preview), types);
  for (const type of types) {
    const start = type.indexOf('<');
    assert.equal(isTypeArgument(type[start - 1], type.slice(start)), true, type);
  }
  assert.equal(preview('x<object>one</object> y<Button disabled>two</Button> z<STRONG>three</STRONG>'), 'xone ytwo zthree');
});
