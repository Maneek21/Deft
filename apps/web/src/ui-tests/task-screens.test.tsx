import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { DndContext } from '@dnd-kit/core';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthContext, useAuth } from '../../test/mounted/deft-auth';
import { BoardColumn } from '@/components/board-column';
import { TaskCardUnified, type UnifiedTask } from '@/components/task-card-unified';
import { TaskFieldMenu } from '@/components/task-field-menu';
import { taskDue } from '@/lib/task-due';
import TaskTimeline from '../app/(app)/tasks/timeline';

// The Tasks screens (170): what a card, a column and the page hold. Widths, drops and dialogs are measured in a browser
// by task-screens-mounted.test.ts.
const src = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function SignedIn({ children }: { children: ReactNode }) {
  return <AuthContext.Provider value={useAuth()}>{children}</AuthContext.Provider>;
}
const render = (children: ReactNode) => renderToStaticMarkup(<SignedIn>{children}</SignedIn>);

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
  assert.match(many, /aria-label="2 more: C, D"/, 'and named');
});

test('where the name is written beside the face, it is said once; the fields sit in the card', () => {
  const html = render(<TaskCardUnified variant="list" task={TASK}><select aria-label="Status for Saddle stitch and trim" /></TaskCardUnified>);
  assert.doesNotMatch(html, /Assigned to Theo/);
  assert.ok(html.includes('>Theo<'));
  assert.match(html, /border-t[^>]*><select aria-label="Status for Saddle stitch and trim"/);
  assert.match(html, /^<div[^>]*rounded-\[var\(--radius-xl\)\][^]*<select[^>]*><\/select><\/div><\/div>$/);
});

test('in Select, the title of a card is not called "Open"', () => {
  assert.match(render(<TaskCardUnified task={TASK} selectionMode onToggleSelect={() => {}} />), /aria-label="Select FEST-4/);
  assert.doesNotMatch(render(<TaskCardUnified task={TASK} selectionMode onToggleSelect={() => {}} />), /aria-label="Open FEST-4/);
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

test('a task in the month says its status by shape and name, and an agent on it is a square', () => {
  const html = render(<TaskCardUnified variant="calendar" task={{ ...TASK, status: 'in_review', assignee_name: 'Build helper', assignee_kind: 'agent' }} />);
  assert.match(html, /role="img" aria-label="In Review"/);
  assert.doesNotMatch(html, /text-\[(?:[0-9]|10)px\]/);
  const face = /<div[^>]*aria-label="Assigned to Build helper"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(face, /title="Build helper"/);
  assert.match(face, /rounded-\[6px\]/);
  assert.ok(html.includes('>P1<'), 'the priority too');
});

test('late and blocked work has the octagon beside its word', () => {
  const late = render(<TaskCardUnified task={{ ...TASK, is_blocked: false, due_date: '2020-01-02' }} />);
  assert.match(late, /lucide-octagon-minus[^]*?>Overdue</);
  assert.match(render(<TaskCardUnified task={{ ...TASK, due_date: null }} />), /lucide-octagon-minus[^]*?>Blocked by FEST-3</);
  assert.doesNotMatch(render(<TaskCardUnified task={{ ...TASK, is_blocked: false, due_date: null }} />), /octagon/);
});

test('the timeline says the status of every bar in words', () => {
  const html = render(<TaskTimeline tasks={[{ id: 't1', number: 4, title: 'Saddle stitch and trim', status: 'in_progress', priority: 'p1', start_date: '2026-12-01', due_date: '2026-12-09', assignee_name: null }]} onTaskClick={() => {}} onTaskPatch={async () => true} projectPrefix="FEST" />);
  const bar = /<div role="button"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(bar, /aria-label="FEST-4 Saddle stitch and trim · In Progress · Dec 1 – Dec 9"/);
  assert.doesNotMatch(bar, /opacity/);
  // Its two ends are beside it, not inside it. They are grips for the mouse: neither the keyboard nor a screen reader meets them.
  const grips = html.match(/<span[^>]*data-grip="(?:start|end)"[^>]*>/g) ?? [];
  assert.equal(grips.length, 2);
  for (const grip of grips) assert.ok(grip.includes('aria-hidden="true"') && !/tabindex|role=/i.test(grip), grip);
  const opener = html.slice(html.indexOf(bar), html.indexOf(grips[0]));
  assert.equal((opener.match(/<div/g) ?? []).length, (opener.match(/<\/div>/g) ?? []).length);
});

test('a field of a task is named, and its button shows the value', () => {
  const html = render(<TaskFieldMenu label="Priority" value={{ text: 'P1 — High' }} items={[]} />);
  assert.match(html, /role="group" aria-label="Priority"[^>]*><button[^>]*aria-haspopup="dialog" aria-expanded="false"/);
  assert.ok(html.includes('>P1 — High<'));
});

test('the Tasks screens keep the new look: no small text, capitals, fixed colours or browser boxes', () => {
  const files = ['app/(app)/tasks/page.tsx', 'app/(app)/tasks/timeline.tsx', ...['board-column', 'focus-first', 'label-picker', 'tag-picker', 'project-settings-modal', 'task-autocomplete', 'task-board', 'task-bulk-bar', 'task-calendar-view', 'task-card-unified', 'task-detail', 'task-field-menu', 'task-filters', 'task-module-record-links', 'task-quick-create', 'task-reference-item', 'task-table'].map((name) => `components/${name}.tsx`)];
  for (const file of files) {
    const code = src(file);
    assert.ok(!/text-\[(?:\d|10)(?:\.\d+)?px\]|text-\[0\.[0-6]\d*rem\]/.test(code), `${file}: text under 11 px`);
    assert.ok(!/\buppercase\b/.test(code), `${file}: capitals`);
    // The colours a new label or tag can get are data.
    assert.ok(/(?:label|tag)-picker/.test(file) || !/#[0-9a-f]{6}\b/i.test(code), `${file}: a fixed colour`);
    assert.ok(!/(?:window\.|[^\w.])(?:confirm|alert)\(/.test(code), `${file}: a browser box`);
  }
});

test('the task page says nothing about internal runtime transport', () => {
  assert.doesNotMatch(src('components/task-detail.tsx'), /Runtime transport/i);
});
