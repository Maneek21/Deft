/**
 * The one place a task status or priority gets its colour and shape (170). The colours are the fixed status pairs in
 * globals.css: they never follow the highlight a person picks. A status is always shown with its shape and its word or
 * accessible name, so two colours that sit close together cannot be mistaken for each other.
 */
import { Circle, CircleCheck, CircleDashed, CircleX, createLucideIcon, type LucideIcon } from 'lucide-react';
import type { CanonicalPriority } from '@/hooks/use-project-resolved-config';
import { STATUS_LABELS, type TaskStatus } from '@/lib/task-status-labels';

export type Priority = CanonicalPriority;

/** In progress: a half-filled circle. */
const CircleHalf = createLucideIcon('circle-half', [
  ['circle', { cx: '12', cy: '12', r: '10', key: 'ring' }],
  ['path', { d: 'M12 6a6 6 0 0 1 0 12z', fill: 'currentColor', stroke: 'none', key: 'fill' }],
]);

/** In review: a three-quarter circle. */
const CircleThreeQuarters = createLucideIcon('circle-three-quarters', [
  ['circle', { cx: '12', cy: '12', r: '10', key: 'ring' }],
  ['path', { d: 'M12 12V6a6 6 0 1 1-6 6z', fill: 'currentColor', stroke: 'none', key: 'fill' }],
]);

type Pair = { fg: string; bg: string };

const pair = (name: 'neutral' | 'progress' | 'review' | 'done' | 'blocked'): Pair => ({
  fg: `var(--status-${name}-fg)`,
  bg: `var(--status-${name}-bg)`,
});

type StatusVisual = Pair & { label: string; icon: LucideIcon };

const status = (id: TaskStatus, colours: Pair, icon: LucideIcon): StatusVisual => ({ label: STATUS_LABELS[id], ...colours, icon });

export const TASK_STATUS_VISUALS: Record<TaskStatus, StatusVisual> = {
  backlog: status('backlog', pair('neutral'), CircleDashed),
  todo: status('todo', pair('neutral'), Circle),
  in_progress: status('in_progress', pair('progress'), CircleHalf),
  in_review: status('in_review', pair('review'), CircleThreeQuarters),
  done: status('done', pair('done'), CircleCheck),
  // Quiet text on the neutral fill.
  cancelled: status('cancelled', { fg: 'var(--outline)', bg: pair('neutral').bg }, CircleX),
};

/** A status the app does not know keeps its own name, in the neutral pair. */
export function statusVisual(id: string): StatusVisual {
  return Object.hasOwn(TASK_STATUS_VISUALS, id)
    ? TASK_STATUS_VISUALS[id as TaskStatus]
    : { label: id, ...pair('neutral'), icon: Circle };
}

/** The six statuses in board order, in the shape the board and table read. */
export const TASK_STATUS_COLUMNS = (Object.keys(STATUS_LABELS) as TaskStatus[]).map((id, order) => ({
  id: id as string,
  label: TASK_STATUS_VISUALS[id].label,
  color: TASK_STATUS_VISUALS[id].fg,
  order,
}));

type PriorityVisual = Pair & { label: string };

/** The label P0 to P3 always shows beside the colour. */
export const PRIORITY_VISUALS: Record<Priority, PriorityVisual> = {
  p0: { label: 'P0', ...pair('blocked') },
  p1: { label: 'P1', ...pair('review') },
  p2: { label: 'P2', ...pair('neutral') },
  p3: { label: 'P3', ...pair('neutral') },
};

export function priorityVisual(priority: string): PriorityVisual {
  return Object.hasOwn(PRIORITY_VISUALS, priority)
    ? PRIORITY_VISUALS[priority as Priority]
    : { label: priority.toUpperCase(), ...pair('neutral') };
}
