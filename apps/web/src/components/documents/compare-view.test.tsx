import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { CompareView } from './compare-view';
import { documentCompareKey } from './document-keys';

// The changes between two versions (S6) over S5's compare (GET
// /api/documents/:id/compare). Browser pass F2: a changed block that carries
// S5's word-level `inline` ops reads as one run of its text, the words taken
// out struck through and the words put in marked as added, each with a label
// screen readers announce. Without `inline`, and for added, removed and moved
// blocks, the rows read as before. The answer sits in SWR's fallback.

const SCOPE = 'org-1:user-olive:session-a:0';
const names = new Map([['u-olive', 'Olive Owner'], ['u-scribe', 'Scribe']]);
const credit = (user_id: string, agent_user_id: string | null = null) => ({ user_id, agent_user_id, version_id: 'v-2', kind: 'auto' });

function render(changes: unknown[], agentsOnly = false): string {
  const key = documentCompareKey(SCOPE, 'doc-1', 'v-1', 'current', agentsOnly)!;
  return renderToStaticMarkup(createElement(SWRConfig, { value: { fallback: { [key]: { changes } }, provider: () => new Map() } },
    createElement(CompareView, { documentId: 'doc-1', scope: SCOPE, from: 'v-1', to: 'current', agentsOnly, names })));
}

const readable = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const count = (markup: string, pattern: RegExp) => (markup.match(pattern) ?? []).length;

const WORD_CHANGE = {
  block_id: 'b1', change: 'changed', before_text: 'The release ships on Friday.', after_text: 'The release ships on Monday.',
  inline: [{ op: 'eq', text: 'The release ships on ' }, { op: 'del', text: 'Friday' }, { op: 'ins', text: 'Monday' }, { op: 'eq', text: '.' }],
  credited: [credit('u-olive')],
};

test('F2: a changed block with inline ops reads as one run: eq plain, del struck through, ins added, each labelled, in order', () => {
  const markup = render([WORD_CHANGE]);
  const text = readable(markup);
  // One mark each, around the changed word only, with the label read before it.
  assert.equal(count(markup, /<del[\s>]/g), 1, 'one removed piece');
  assert.equal(count(markup, /<ins[\s>]/g), 1, 'one added piece');
  assert.match(markup, /<del[^>]*>(?:(?!<\/del>)[\s\S])*removed:(?:(?!<\/del>)[\s\S])*Friday(?:(?!<\/del>)[\s\S])*<\/del>/, 'Friday is the removed piece, labelled');
  assert.match(markup, /<ins[^>]*>(?:(?!<\/ins>)[\s\S])*added:(?:(?!<\/ins>)[\s\S])*Monday(?:(?!<\/ins>)[\s\S])*<\/ins>/, 'Monday is the added piece, labelled');
  assert.match(markup, /<del[^>]*>(?:(?!<\/del>)[\s\S])*line-through/, 'the removed piece is struck through');
  assert.match(markup, /class="sr-only"[^>]*>removed: </, 'the removed label is for screen readers');
  assert.match(markup, /class="sr-only"[^>]*>added: </, 'the added label is for screen readers');
  assert.match(text, /The release ships on removed: Friday added: Monday \./, 'eq, del, ins, eq in order');
  // Not the whole old line struck out and the whole new line added.
  assert.doesNotMatch(text, /Removed: The release ships on Friday\./);
  assert.doesNotMatch(text, /Added: The release ships on Monday\./);
  // The added and removed colours the rows already use, and the run wraps.
  assert.match(markup, /var\(--diff-del-fg\)/);
  assert.match(markup, /var\(--diff-ins-fg\)/);
  assert.match(markup, /data-inline-diff="b1"[^>]*class="[^"]*whitespace-pre-wrap[^"]*\[overflow-wrap:anywhere\]/);
  // The credit line stays.
  assert.match(text, /By Olive Owner/);
});

test('F2: a changed block without inline, an added block, a removed block and a moved block read as before', () => {
  const markup = render([
    { block_id: 'b2', change: 'changed', before_text: 'Old plan line', after_text: 'New plan line', credited: [credit('u-olive')] },
    { block_id: 'b3', change: 'added', after_text: 'A brand new line', credited: [credit('u-olive', 'u-scribe')] },
    { block_id: 'b4', change: 'removed', before_text: 'A line taken out', credited: [] },
    { block_id: 'b5', change: 'moved', before_text: 'A line moved', after_text: 'A line moved', credited: [] },
  ]);
  const text = readable(markup);
  assert.match(text, /Removed: Old plan line/, 'the whole old line, as before');
  assert.match(text, /Added: New plan line/, 'the whole new line, as before');
  assert.match(text, /Added: A brand new line/);
  assert.match(text, /Removed: A line taken out/);
  assert.match(text, /Moved: A line moved/);
  assert.doesNotMatch(markup, /data-inline-diff/, 'no word-level run without inline ops');
  assert.match(text, /By Olive Owner via Scribe/);
});

test('"Agents only" says that a paragraph is shown whole, with what people wrote in it; every change says nothing', () => {
  const line = 'Paragraphs an agent changed, each shown whole. People may have written in them too.';
  assert.ok(readable(render([WORD_CHANGE], true)).includes(line));
  assert.ok(!readable(render([WORD_CHANGE])).includes(line));
  assert.ok(!readable(render([], true)).includes(line), 'nothing to explain');
});
