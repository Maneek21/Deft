'use client';

// The desktop view switcher of the tasks page (Board, Table, Timeline, …),
// with a project's Docs view after them while the server's switch is on.
// Exactly one pill is the active one: while Docs is shown, no other view is
// pressed, even though the page keeps its last view for when Docs closes.

import type { ReactNode } from 'react';
import { FileText } from 'lucide-react';

export type TaskViewPillOption<V extends string> = { value: V; label: string; icon: ReactNode };

export function TaskViewPills<V extends string>({ options, view, docsView, docsOffered, onSelect }: {
  options: ReadonlyArray<TaskViewPillOption<V>>;
  /** The page's current task view; kept while Docs is shown. */
  view: V;
  /** True while the project's Docs view is shown. */
  docsView: boolean;
  /** True while the Docs pill is offered (switch on, a project open). */
  docsOffered: boolean;
  onSelect: (value: V | 'docs') => void;
}) {
  const pill = (active: boolean) => ({
    background: active ? 'var(--accent-fill)' : 'transparent',
    color: active ? 'white' : 'var(--muted)',
    fontFamily: 'var(--font-heading)',
  });
  return (
    <>
      {options.map((option) => {
        const active = !docsView && view === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-label={`${option.label} view`}
            aria-pressed={active}
            onClick={() => onSelect(option.value)}
            className="deft-pill"
            data-active={active}
            style={pill(active)}
          >
            {option.icon}
            <span className="hidden md:inline">{option.label}</span>
          </button>
        );
      })}
      {docsOffered && (
        <button
          type="button"
          aria-label="Docs view"
          aria-pressed={docsView}
          onClick={() => onSelect('docs')}
          className="deft-pill"
          data-active={docsView}
          style={pill(docsView)}
        >
          <FileText size={14} />
          <span className="hidden md:inline">Docs</span>
        </button>
      )}
    </>
  );
}
