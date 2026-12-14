import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskViewPills } from './task-view-pills';

// The tasks page's view switcher: exactly one tab is selected, and while a
// project's Docs view is shown that tab is Docs, not the view the page keeps
// for later. Since 170 it is the shared SegmentedTabs.

const OPTIONS = [
  { value: 'board', label: 'Board' },
  { value: 'table', label: 'Table' },
] as const;

/** Each tab's name with its aria-selected value, in order. */
const pills = (html: string) => [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map((m) => ({
  name: [...m[2]!.matchAll(/>([^<]+)</g)].map((text) => text[1]).join(''),
  selected: m[1]!.match(/aria-selected="([^"]*)"/)?.[1] ?? null,
}));
const render = (docsView: boolean, docsOffered = true) => pills(renderToStaticMarkup(createElement(TaskViewPills<'board' | 'table'>, {
  options: OPTIONS, view: 'board', docsView, docsOffered, onSelect: () => {},
})));

test('while Docs is shown, Docs is the one selected tab and the kept view is not selected', () => {
  assert.deepEqual(render(true), [
    { name: 'Board', selected: 'false' },
    { name: 'Table', selected: 'false' },
    { name: 'Docs', selected: 'true' },
  ]);
});

test('with Docs offered but not shown, the current view is the one selected tab', () => {
  assert.deepEqual(render(false), [
    { name: 'Board', selected: 'true' },
    { name: 'Table', selected: 'false' },
    { name: 'Docs', selected: 'false' },
  ]);
});

test('with the switch off there is no Docs tab', () => {
  assert.deepEqual(render(false, false).map((pill) => pill.name), ['Board', 'Table']);
});
