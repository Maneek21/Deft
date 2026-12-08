import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskViewPills } from './task-view-pills';

// The tasks page's view switcher: exactly one pill is pressed and filled, and
// while a project's Docs view is shown that pill is Docs, not the view the
// page keeps for later (Sol review of #711 at e44fa58ab).

const OPTIONS = [
  { value: 'board', label: 'Board', icon: null },
  { value: 'table', label: 'Table', icon: null },
] as const;

/** Each pill's name with its aria-pressed and data-active values, in order. */
const pills = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map((m) => {
  const tag = m[0];
  return {
    name: tag.match(/aria-label="([^"]*)"/)?.[1],
    pressed: tag.match(/aria-pressed="([^"]*)"/)?.[1] ?? null,
    active: tag.match(/data-active="([^"]*)"/)?.[1] ?? null,
  };
});
const render = (docsView: boolean, docsOffered = true) => pills(renderToStaticMarkup(createElement(TaskViewPills<'board' | 'table'>, {
  options: OPTIONS, view: 'board', docsView, docsOffered, onSelect: () => {},
})));

test('while Docs is shown, Docs is the one pressed pill and the kept view is not pressed', () => {
  assert.deepEqual(render(true), [
    { name: 'Board view', pressed: 'false', active: 'false' },
    { name: 'Table view', pressed: 'false', active: 'false' },
    { name: 'Docs view', pressed: 'true', active: 'true' },
  ]);
});

test('with Docs offered but not shown, the current view is the one pressed pill', () => {
  assert.deepEqual(render(false), [
    { name: 'Board view', pressed: 'true', active: 'true' },
    { name: 'Table view', pressed: 'false', active: 'false' },
    { name: 'Docs view', pressed: 'false', active: 'false' },
  ]);
});

test('with the switch off there is no Docs pill', () => {
  assert.deepEqual(render(false, false).map((pill) => pill.name), ['Board view', 'Table view']);
});
