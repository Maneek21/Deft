import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CHANGED_SINCE_LONG } from '@/lib/document-copy';
import type { SuggestionReview } from '@/lib/suggestion-review';
import { SuggestionChangeList } from './suggestion-change-list';
import { ChangeRow } from './change-row';

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const blocks: SuggestionReview['blocks'] = [
  { block_id: 'one', before: paragraph('Before'), after: paragraph('After'), conflict: true },
  { block_id: 'two', before: null, after: paragraph('Inserted'), conflict: false },
  { block_id: 'three', before: paragraph('Deleted'), after: null, conflict: false },
];
const render = (props = {}) => renderToStaticMarkup(createElement(SuggestionChangeList, {
  blocks, selected: new Set(['one']), density: 'comfortable', onToggle: () => {}, ...props,
}));

test('the ordered list shows changes with labels only for new and removed blocks', () => {
  const markup = render();
  assert.match(markup, /<ol[^>]*aria-label="Suggested changes"/);
  assert.equal((markup.match(/<li\b/g) ?? []).length, 3);
  assert.equal((markup.match(/>New</g) ?? []).length, 1);
  assert.equal((markup.match(/>Removed</g) ?? []).length, 1);
  assert.doesNotMatch(markup, />Changed</);
  assert.match(markup, /class="sr-only">Removed: <\/span>/);
  assert.match(markup, /class="sr-only">Added: <\/span>/);
  assert.ok(markup.includes(CHANGED_SINCE_LONG));
});

test('checkbox names and selection match each change', () => {
  const inputs = render().match(/<input\b[^>]*>/g) ?? [];
  assert.equal(inputs.length, 3);
  inputs.forEach((input, i) => {
    assert.ok(input.includes(`aria-label="Include change ${i + 1}"`));
    assert.equal(/\bchecked=""/.test(input), i === 0);
  });
});

test('a limited list shows the initial rows and reveal control', () => {
  const five = [...blocks, { ...blocks[0]!, block_id: 'four' }, { ...blocks[0]!, block_id: 'five' }];
  const markup = render({ blocks: five, limit: 2 });
  assert.equal((markup.match(/<li\b/g) ?? []).length, 2);
  assert.match(markup, />Show 3 more<\/button>/);
});

test('read-only lists omit checkboxes; disabled lists disable controls', () => {
  assert.doesNotMatch(render({ onToggle: undefined }), /type="checkbox"/);
  const markup = render({ disabled: true });
  for (const input of markup.match(/<input\b[^>]*>/g) ?? []) assert.match(input, /disabled=""/);
});

test('activatable rows have keyboard names and an active background', () => {
  const markup = render({ onActivate: () => {}, activeIndex: 1 });
  for (let i = 1; i <= 3; i++) assert.ok(markup.includes(`aria-label="Show change ${i} in the document"`));
  assert.equal((markup.match(/tabindex="0"/g) ?? []).length, 3);
  assert.ok(markup.includes('var(--bg-hover)'));
  // Final review M3: each change is a role="button" (Enter and Space), beside the checkbox, never around it; the list
  // items stay list items, and the change's text is the button's description.
  assert.equal((markup.match(/role="button"/g) ?? []).length, 3);
  for (const item of markup.match(/<li\b[^>]*>/g) ?? []) {
    assert.doesNotMatch(item, /role=|tabindex=|aria-label=/, 'the list item is a plain list item');
  }
  for (const button of markup.match(/<div[^>]*role="button"[^>]*>/g) ?? []) {
    const described = /aria-describedby="([^"]+)"/.exec(button)?.[1];
    assert.ok(described && markup.includes(`id="${described}"`), 'described by its change');
  }
  const rows = markup.match(/<li\b[\s\S]*?<\/li>/g) ?? [];
  for (const row of rows) {
    const button = row.indexOf('role="button"');
    const checkbox = row.indexOf('type="checkbox"');
    assert.ok(checkbox >= 0 && checkbox < button, 'the checkbox comes before the button');
    assert.doesNotMatch(row.slice(button), /type="checkbox"/, 'the checkbox is not inside the button');
  }
});

test('empty blocks and diff semantics survive both densities', () => {
  for (const density of ['compact', 'comfortable'] as const) {
    const markup = renderToStaticMarkup(createElement(ChangeRow, { before: paragraph(''), after: paragraph(''), conflict: false, density }));
    assert.equal((markup.match(/An empty block/g) ?? []).length, 2);
    assert.match(markup, /<del\b/);
    assert.match(markup, /<ins\b/);
    assert.ok(markup.includes('var(--diff-del-fg)'));
    assert.ok(markup.includes('var(--diff-ins-fg)'));
    assert.ok(markup.includes(density === 'compact' ? 'text-[12px]' : 'text-[12.5px]'));
  }
});

// Polish2 fix round 1 (review I2): the approval card has no document to place its changes in, so it shows no ordinal
// that could disagree with the document's numbers: each change is named by its text, and the list keeps its order.
test('polish2 r1 (I2): an unnumbered list shows no change numbers and names each checkbox by its change', () => {
  const markup = render({ numbered: false, selected: new Set(['one', 'two', 'three']) });
  assert.doesNotMatch(markup, /data-change-number/);
  assert.doesNotMatch(markup, /Include change \d/);
  const inputs = markup.match(/<input\b[^>]*>/g) ?? [];
  assert.deepEqual(inputs.map((input) => /aria-label="([^"]*)"/.exec(input)?.[1]),
    ['Include change: After', 'Include change: Inserted', 'Include change: Deleted']);
  // Numbered (the document's review panel) is unchanged.
  assert.equal((render().match(/data-change-number=""/g) ?? []).length, 3);
  // A long change is cut short in its name.
  const long = 'x'.repeat(200);
  const one = renderToStaticMarkup(createElement(SuggestionChangeList, {
    blocks: [{ block_id: 'l', before: null, after: paragraph(long), conflict: false }], selected: new Set(['l']), density: 'compact',
    onToggle: () => {}, numbered: false,
  }));
  const name = /aria-label="([^"]*)"/.exec(one.match(/<input\b[^>]*>/)![0])![1]!;
  assert.ok(name.length < 100 && name.endsWith('…'), name);
});