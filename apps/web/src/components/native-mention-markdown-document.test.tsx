import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeMentionKindSchema } from '@deft/shared';
import { NativeMentionMarkdown } from './native-mention-markdown';

const id = '7d1f0c2a-5b8e-4c3a-9f61-2e4b8a0d9c17';

test('a document token in plain markdown gets the same reference wrapper as the HTML renderer', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown chat content={'Prices are in [[deft:document:' + id + ']] for review'} />);
  assert.match(html, new RegExp('<span data-deft-ref-kind="document" data-deft-ref-id="' + id + '">'));
  assert.doesNotMatch(html, /\[\[deft:/);
});

test('every native mention kind is turned into a reference, in chat and outside it', () => {
  for (const kind of NativeMentionKindSchema.options) {
    for (const chat of [true, false]) {
      const html = renderToStaticMarkup(<NativeMentionMarkdown chat={chat} content={'See @[[deft:' + kind + ':' + id + ']] today'} />);
      assert.match(html, new RegExp('<span data-deft-ref-kind="' + kind + '" data-deft-ref-id="' + id + '">'), `${kind} chat=${chat}`);
      assert.doesNotMatch(html, /\[\[deft:/, `${kind} chat=${chat}`);
    }
  }
});

test('a token of an unknown kind, or inside code, stays as text', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown chat content={'[[deft:folder:' + id + ']] and `[[deft:document:' + id + ']]`'} />);
  assert.doesNotMatch(html, /data-deft-ref-kind/);
  assert.match(html, /\[\[deft:folder:/);
  assert.match(html, /<code>\[\[deft:document:/);
});
