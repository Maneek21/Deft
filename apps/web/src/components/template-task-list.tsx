'use client';

import { descriptionToPlainText } from '@deft/shared/rich-text';
import { formatDueDate } from '@/lib/due-date';
import { statusLabel } from '@/lib/task-status-labels';
import { dueOn, type TemplateSubtask, type TemplateTask } from '@/lib/task-templates';
import { PriorityTag } from './priority-tag';

const daysFromStart = (days: number) => (days === 0 ? 'On the start day' : `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ${days > 0 ? 'after' : 'before'} the start`);

function Item({ task, start, number }: { task: TemplateSubtask; start?: string; number?: number }) {
  const offset = task.due_offset_days;
  const due = start ? dueOn(start, offset) : null;
  const description = descriptionToPlainText(task.description);
  const facts = [
    typeof offset !== 'number' ? null : due ? `Due ${formatDueDate(due)}` : daysFromStart(offset),
    task.status && task.status !== 'backlog' ? statusLabel(task.status) : null,
    task.estimation ? `Estimate ${task.estimation}` : null,
    ...(task.labels ?? []),
  ].filter(Boolean);
  return (
    <div className="flex items-start gap-2">
      {number !== undefined && <span aria-hidden="true" className="deft-num min-w-[18px] shrink-0 text-[12px] font-medium leading-[18px] text-[var(--outline)]">{number}.</span>}
      <div className="min-w-0 flex-1">
        <p className="flex items-start gap-2 text-[13px] leading-[18px] text-[var(--on-surface)]">
          <span className="min-w-0 [overflow-wrap:anywhere]">{task.title}</span>
          {task.priority && task.priority !== 'p2' && <PriorityTag priority={task.priority} />}
        </p>
        {facts.length > 0 && <p className="text-[12px] leading-4 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{facts.join(' · ')}</p>}
        {description && <p className="mt-0.5 whitespace-pre-line text-[12px] leading-4 text-[var(--outline)] [overflow-wrap:anywhere]">{description}</p>}
      </div>
    </div>
  );
}

/** A template's tasks to read. With `start`, each shows the day it will be due, else how far it is from the start. */
export function TemplateTaskList({ tasks, start }: { tasks: ReadonlyArray<TemplateTask>; start?: string }) {
  return (
    <ol aria-label="Tasks in this template" className="flex flex-col gap-2.5">
      {tasks.map((task, index) => (
        <li key={index}>
          <Item task={task} start={start} number={index + 1} />
          {task.subtasks && task.subtasks.length > 0 && (
            <ul aria-label={`Subtasks of ${task.title}`} className="ml-[26px] mt-2 flex flex-col gap-2 border-l border-[var(--ghost-border)] pl-3">
              {task.subtasks.map((subtask, order) => <li key={order}><Item task={subtask} start={start} /></li>)}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}
