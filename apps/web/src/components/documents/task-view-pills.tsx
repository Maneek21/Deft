'use client';

// The desktop view switcher of the tasks page (Board, Table, Timeline, …),
// with a project's Docs view after them while the server's switch is on.
// Exactly one tab is the open one: while Docs is shown, no other view is
// selected, even though the page keeps its last view for when Docs closes.

import { SegmentedTabs } from '@/components/segmented-tabs';

export type TaskViewPillOption<V extends string> = { value: V; label: string };

/** The id of the element that holds the open view. */
export const TASK_VIEW_PANEL_ID = 'task-view';

export function TaskViewPills<V extends string>({ options, view, docsView, docsOffered, onSelect }: {
  options: ReadonlyArray<TaskViewPillOption<V>>;
  /** The page's current task view; kept while Docs is shown. */
  view: V;
  /** True while the project's Docs view is shown. */
  docsView: boolean;
  /** True while the Docs tab is offered (switch on, a project open). */
  docsOffered: boolean;
  onSelect: (value: V | 'docs') => void;
}) {
  return (
    <SegmentedTabs<V | 'docs'>
      label="Task view"
      panelId={TASK_VIEW_PANEL_ID}
      items={[...options.map((option) => ({ id: option.value, label: option.label })), ...(docsOffered ? [{ id: 'docs' as const, label: 'Docs' }] : [])]}
      value={docsView ? 'docs' : view}
      onChange={onSelect}
    />
  );
}
