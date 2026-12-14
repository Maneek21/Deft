import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { DndContext } from '@dnd-kit/core';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { BoardColumn } from '@/components/board-column';
import { TaskCardUnified, type UnifiedTask } from '@/components/task-card-unified';
import { taskDue } from '@/lib/task-due';

// The Tasks screens (170): what a card, a column and the page hold. Widths, drops and dialogs are measured in a browser
// by task-screens-mounted.test.ts.
const src = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

const TASK: UnifiedTask = {
  id: 't1', number: 4, title: 'Saddle stitch and trim', status: 'todo', priority: 'p1', project_prefix: 'FEST',
  assignee_id: 'u1', assignee_name: 'Theo', estimation: 'm', recurrence: 'weekly', is_blocked: true, blocked_by_label: 'Blocked by FEST-3',
  labels: [{ id: 'l1', name: 'Print', color: '#336699' }], subtask_count: 4, subtask_done_count: 1, reactions: [{ emoji: '👍', count: 2, mine: true }],
};

test('a card shows its key as the shared tag, and keeps everything it held before', () => {
  const html = render(<TaskCardUnified task={TASK} projectPrefix="FEST" onClick={() => {}} />);
  assert.match(html, /class="deft-key [^"]*">FEST-4<\/span>/);
  for (const text of ['Saddle stitch and trim', 'P1', 'M', 'Print', 'Recurring', '1/4', 'Blocked by FEST-3', '👍']) assert.ok(html.includes(`>${text}<`), text);
  assert.match(html, /aria-label="Assigned to Theo"/);
  assert.match(html, /aria-label="Open FEST-4: Saddle stitch and trim"/, 'the title opens the task from the keyboard');
  assert.doesNotMatch(render(<TaskCardUnified task={TASK} hidePrefixIds />), /deft-key/, 'a person who hides keys does not get them back');
});

test('a label keeps its colour as a dot, beside readable text', () => {
  const html = render(<TaskCardUnified task={TASK} />);
  assert.match(html, /style="background:#336699"><\/span><span[^>]*>Print</);
  assert.doesNotMatch(html, /[^-]color:#336699/);
});

test('an agent on a task is a square, a person a circle', () => {
  const person = render(<TaskCardUnified task={TASK} />);
  const agent = render(<TaskCardUnified task={{ ...TASK, assignee_name: 'Build helper', assignee_kind: 'agent' }} />);
  const avatar = (html: string) => /<div[^>]*aria-label="Assigned to [^"]*"[^>]*>/.exec(html)![0];
  assert.match(avatar(person), /rounded-full/);
  assert.match(avatar(agent), /rounded-\[6px\]/);
  const many = render(<TaskCardUnified task={{ ...TASK, additional_assignees: ['A', 'B', 'C', 'D'].map((name) => ({ user_id: name, user_name: name, user_avatar: null })) }} />);
  assert.ok(many.includes('>+<!-- -->2<') || many.includes('>+2<'), 'two others show, the rest are counted');
});

test('an open column names its add and fold buttons; a folded one is one button with its name and count', () => {
  const column = (folded: boolean) => render(<DndContext><BoardColumn id="backlog" label="Backlog" count={1} onAdd={() => {}} folded={folded} onToggleFold={() => {}}><i>card</i></BoardColumn></DndContext>);
  const open = column(false);
  assert.match(open, /aria-label="Add task to Backlog"/);
  assert.match(open, /aria-expanded="true"[^>]*aria-label="Fold Backlog"/);
  assert.match(open, /min-w-\[180px\] max-w-\[320px\] flex-\[1_1_180px\]/);
  const strip = column(true);
  assert.equal((strip.match(/<button/g) ?? []).length, 1);
  assert.match(strip, /aria-expanded="false"[^>]*aria-label="Open Backlog, 1 task"/);
  assert.match(strip, /\bw-11\b/);
  assert.doesNotMatch(strip, /card/);
});

test('due dates use the fixed status colours, and finished work is never overdue', () => {
  const now = new Date(2026, 11, 14, 12);
  assert.deepEqual(taskDue('2026-12-10', 'todo', now), { date: 'Dec 10', text: 'Dec 10', color: 'var(--status-blocked-fg)', badge: 'Overdue', badgeBg: 'var(--status-blocked-bg)', overdue: true });
  assert.equal(taskDue('2026-12-14', 'todo', now)?.color, 'var(--status-review-fg)');
  assert.equal(taskDue('2026-12-15', 'todo', now)?.text, 'Due tomorrow');
  assert.equal(taskDue('2026-12-10', 'done', now)?.badge, undefined);
  assert.equal(taskDue('2027-01-02', 'todo', now)?.text, 'Jan 2, 2027');
  assert.equal(taskDue(null, 'todo', now), null);
});
