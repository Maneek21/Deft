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

test('tokens in a fenced code block stay as text, and several tokens in one line each become a reference', () => {
  const fenced = renderToStaticMarkup(<NativeMentionMarkdown chat content={'```\n[[deft:document:' + id + ']]\n```'} />);
  assert.doesNotMatch(fenced, /data-deft-ref-kind/);
  assert.match(fenced, /<code>\[\[deft:document:/);
  const other = '3a9c1e7b-2d4f-4b6a-8c0e-5f1d2a3b4c5d';
  const line = renderToStaticMarkup(<NativeMentionMarkdown chat content={'[[deft:document:' + id + ']] then [[deft:task:' + other + ']]'} />);
  assert.match(line, new RegExp('<span data-deft-ref-kind="document" data-deft-ref-id="' + id + '">'));
  assert.match(line, new RegExp('<span data-deft-ref-kind="task" data-deft-ref-id="' + other + '">'));
  assert.doesNotMatch(line, /\[\[deft:/);
});
