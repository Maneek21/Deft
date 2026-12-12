import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText } from '../src/rich-text.js';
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
