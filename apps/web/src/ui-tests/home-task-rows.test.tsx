// Home's Today, Review and Calendar rows show a task's status by its shape and its priority by its word (170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as icons from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusMark } from '@/components/status-mark';
import { RecordKey } from '@/components/record-key';
import * as shared from '@/app/(app)/dashboard/lib/shared';
import * as helpers from '@/app/(app)/dashboard/lib/dashboard-helpers';
import * as calendar from '@/lib/calendar';
import * as time from '@/lib/time';
import * as dueDate from '@/lib/due-date';
import { STATUS_LABELS } from '@/lib/task-status-labels';
import { PRIORITY_VISUALS, TASK_STATUS_VISUALS } from '@/lib/task-visuals';

type Widget = { Component: React.ComponentType<Record<string, unknown>> };

/** Loads a widget file with the dashboard data provider replaced by `data`, and nothing else unless `react` is given. */
function widget(file: string, name: string, data: unknown, react: unknown = React): Widget {
  const source = readFileSync(new URL(`../app/(app)/dashboard/widgets/${file}.tsx`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const modules: Record<string, unknown> = {
    react,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': icons,
    'next/link': { __esModule: true, default: 'a' },
    '../lib/data-provider': { useDashboardData: () => data },
    '../lib/shared': shared,
    '../lib/dashboard-helpers': helpers,
    '@/lib/calendar': calendar,
    '@/lib/time': time,
    '@/lib/due-date': dueDate,
    '@/components/status-mark': { StatusMark },
    '@/components/record-key': { RecordKey },
  };
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(code, {
    exports,
    require: (id: string) => {
      assert.ok(id in modules, `the test knows the import ${id}`);
      return modules[id];
    },
  });
  return exports[name] as Widget;
}

const task = (id: string, status: keyof typeof STATUS_LABELS, priority: 'p0' | 'p1' | 'p2' | 'p3') => ({
  id, title: `Task ${id}`, status, priority, number: 1, project_prefix: 'BCN', project_name: 'Beacon', due_date: '2026-12-14',
});

/** Every row says its status in a shape with a name, and its priority in a word on the priority's own pair. */
function showsBoth(html: string, rows: Array<ReturnType<typeof task>>) {
  const links = [...html.matchAll(/<a\b[^]*?<\/a>/g)].map((match) => match[0]);
  assert.equal(links.length, rows.length);
  for (const row of rows) {
    const link = links.find((candidate) => candidate.includes(row.title));
    assert.ok(link, row.title);
    const word = STATUS_LABELS[row.status];
    const colour = TASK_STATUS_VISUALS[row.status].fg;
    assert.ok(link.includes(`aria-label="${word}"`), `${row.title} names ${word}`);
    assert.ok(link.includes(`color:${colour}`), `${row.title} takes the ${word} colour`);
    const pair = PRIORITY_VISUALS[row.priority];
    const tag = [...link.matchAll(/<span[^>]*style="([^"]*)"[^>]*>(P[0-3])<\/span>/g)];
    assert.equal(tag.length, 1, `${row.title} writes its priority once`);
    assert.equal(tag[0]![2], pair.label);
    assert.ok(tag[0]![1]!.includes(`color:${pair.fg}`) && tag[0]![1]!.includes(`background:${pair.bg}`), `${row.title} takes the ${pair.label} pair`);
  }
}

const rows = [task('a', 'todo', 'p2'), task('b', 'in_review', 'p3'), task('c', 'done', 'p0'), task('d', 'in_progress', 'p1')];

test('Today rows show the status shape and the written priority', () => {
  const today = widget('today', 'todayDefinition', { core: { overdue: [], due_today: rows, due_this_week: [] }, coreError: null });
  showsBoth(renderToStaticMarkup(React.createElement(today.Component, {})), rows);
});

test('In review rows show the status shape and the written priority', () => {
  const inReview = [task('a', 'in_review', 'p2'), task('b', 'in_review', 'p3')];
  const review = widget('review', 'reviewDefinition', { core: { my_work: inReview }, coreError: null });
  showsBoth(renderToStaticMarkup(React.createElement(review.Component, {})), inReview);
});

test('the Calendar widget’s day list shows the status shape and the written priority', () => {
  const day = calendar.toDateKey(new Date(2026, 11, 14, 12));
  const data = { tasks: rows, events: [], documents: [] };
  // The widget loads in an effect, which a static render does not run. Its state is set in the order the widget declares
  // it: month, data, loading, error, chosen day.
  let call = 0;
  const seeded: Record<number, unknown> = { 0: new Date(2026, 11, 1), 1: data, 2: false, 4: day };
  const react = {
    ...React,
    useState: (initial: unknown) => {
      const index = call++;
      // Every call reaches React, seeded or not, so its hooks stay in order.
      const real = React.useState(initial);
      return index in seeded ? [seeded[index], () => {}] : real;
    },
  };
  const cal = widget('calendar', 'calendarDefinition', { widgetContext: { api: {} } }, react);
  showsBoth(renderToStaticMarkup(React.createElement(cal.Component, {})), rows);
});
