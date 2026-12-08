import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardColumn } from './board-column';

type Props = Parameters<typeof BoardColumn>[0];
const render = (props: Omit<Props, 'children'>, children: Props['children'] = null) => renderToStaticMarkup(createElement(BoardColumn, props as Props, children));

test('the Tasks board column is unchanged: add button, "No tasks", no label of its own', () => {
  const html = render({ id: 'todo', label: 'To Do', count: 0, onAdd: () => undefined });
  assert.match(html, /^<div class="flex flex-col w-\[280px\] min-w-\[280px\] rounded-lg"/);
  assert.doesNotMatch(html, /^<div[^>]*aria-label/);
  assert.match(html, /<button[^>]*aria-label="Add task to To Do"/);
  assert.match(html, />No tasks</);
  assert.match(html, />To Do</);
});

test('a column with no add action shows no add button', () => {
  const html = render({ id: 'column:planned', label: 'Planned', count: 2 }, 'cards');
  assert.doesNotMatch(html, /Add task to/);
  assert.doesNotMatch(html, /<button/);
  assert.match(html, />Planned</);
  assert.match(html, />2</);
  assert.match(html, /cards/);
});

test('a caller-set label makes the column a named section', () => {
  const html = render({ id: 'column:planned', label: 'Planned', ariaLabel: 'Stage: Planned', count: 1 }, 'cards');
  assert.match(html, /^<section aria-label="Stage: Planned" class="flex flex-col w-\[280px\] min-w-\[280px\] rounded-lg"/);
  assert.match(html, /<\/section>$/);
});

test('the dot takes the caller\'s colour, and falls back to the task status colour', () => {
  assert.match(render({ id: 'column:planned', label: 'Planned', count: 1, color: 'rgb(1, 2, 3)' }), /background:rgb\(1, 2, 3\)/);
  assert.match(render({ id: 'done', label: 'Done', count: 1, onAdd: () => undefined }), /background:var\(--success\)/);
  // An App column's id is prefixed, so it never picks up a task status colour or the in-progress pulse.
  const html = render({ id: 'column:in_progress', label: 'In progress', count: 1 });
  assert.match(html, /background:var\(--muted\)/);
  assert.doesNotMatch(html, /status-pulse/);
});

test('an empty column says what the caller asks, and a filled one says nothing', () => {
  assert.match(render({ id: 'column:planned', label: 'Planned', count: 0, emptyLabel: 'No records' }), />No records</);
  assert.doesNotMatch(render({ id: 'column:planned', label: 'Planned', count: 0, emptyLabel: 'No records' }), /No tasks/);
  assert.doesNotMatch(render({ id: 'column:planned', label: 'Planned', count: 3, emptyLabel: 'No records' }, 'cards'), /No records|No tasks/);
});

test('a long column name is cut short inside the column, and its full text stays reachable', () => {
  const name = 'Awaitingconfirmationfromtheexternalcertificationauthority';
  const html = render({ id: 'column:long', label: name, ariaLabel: `Stage: ${name}`, count: 12 }, 'cards');
  // The name can shrink and ends in an ellipsis; the count never shrinks.
  assert.match(html, new RegExp(`<span[^>]*class="[^"]*\\bmin-w-0\\b[^"]*\\btruncate\\b[^"]*"[^>]*>${name}</span>`));
  assert.match(html, new RegExp(`<span[^>]*title="${name}"[^>]*>${name}</span>`));
  assert.match(html, /<span[^>]*class="[^"]*\bflex-shrink-0\b[^"]*"[^>]*>12<\/span>/);
  assert.match(html, new RegExp(`^<section aria-label="Stage: ${name}"`));
});

test('only a column that can collapse has a header button', () => {
  const fixed = render({ id: 'todo', label: 'To Do', count: 1, onAdd: () => undefined });
  assert.equal((fixed.match(/<button/g) ?? []).length, 1, 'the add button only');
  assert.doesNotMatch(fixed, /aria-expanded/);
  const open = render({ id: 'cancelled', label: 'Cancelled', count: 1, onAdd: () => undefined, collapsible: true, collapsed: false, onToggleCollapse: () => undefined }, 'cards');
  assert.match(open, /<button[^>]*aria-expanded="true"[^>]*aria-label="Collapse Cancelled column"/);
  assert.match(open, /cards/);
  const closed = render({ id: 'cancelled', label: 'Cancelled', count: 1, onAdd: () => undefined, collapsible: true, collapsed: true, onToggleCollapse: () => undefined }, 'cards');
  assert.match(closed, /<button[^>]*aria-expanded="false"[^>]*aria-label="Expand Cancelled column"/);
  assert.doesNotMatch(closed, /cards/);
});
