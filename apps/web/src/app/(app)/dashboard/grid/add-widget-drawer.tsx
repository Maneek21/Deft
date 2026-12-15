'use client';

/**
 * AddWidgetDrawer — right-side modal dialog listing every widget the user hasn't placed.
 *
 * Unmounts cleanly when closed so off-screen buttons are never focusable.
 * When open, exposes role="dialog", aria-modal="true", labelled heading,
 * Escape-to-close, Tab trapping, and return-focus to the opener.
 */
import { useId, useRef, type RefObject } from 'react';
import { X, Plus } from 'lucide-react';
import { allWidgets } from '../lib/registry';
import { useDialogA11y } from '../lib/use-dialog-a11y';
import type { DashboardLayout, WidgetContext } from '../lib/widget-types';

export type AddWidgetDrawerProps = {
  open: boolean;
  onClose: () => void;
  layout: DashboardLayout;
  ctx: WidgetContext;
  onAdd: (widgetId: string) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
};

const CATEGORY_LABEL: Record<string, string> = {
  work: 'Work',
  calendar: 'Calendar',
  team: 'Team',
  agent: 'Agent',
  activity: 'Activity',
  insights: 'Insights',
  external: 'External',
};

export function AddWidgetDrawer({
  open,
  onClose,
  layout,
  ctx,
  onAdd,
  returnFocusRef,
}: AddWidgetDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useDialogA11y({ open, onClose, panelRef, returnFocusRef });

  if (!open) return null;

  const placedIds = new Set(layout.placements.map(p => p.widgetId));
  const available = allWidgets()
    // A fixed card is never offered: where a saved layout has none, it already stands above the grid.
    .filter(w => !placedIds.has(w.id) && !w.fixed)
    .filter(w => !w.visibleWhen || w.visibleWhen(ctx));

  const byCategory = available.reduce<Record<string, typeof available>>((acc, w) => {
    (acc[w.category] ||= []).push(w);
    return acc;
  }, {});

  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="deft-scrim fixed inset-0 z-[90]" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="fixed bottom-0 right-0 top-0 z-[91] flex w-[min(360px,100vw)] flex-col border-l border-[var(--ghost-border)] bg-[var(--surface-container)] shadow-[var(--shadow-dialog)] outline-none"
      >
        <header className="flex items-center justify-between border-b border-[var(--ghost-border)] px-[18px] py-4">
          <div>
            <h2 id={titleId} className="deft-section-title m-0 text-[var(--on-surface)]">Add a widget</h2>
            <p className="mb-0 mt-0.5 text-[12px] text-[var(--on-surface-variant)]">
              {available.length === 0 ? 'Every widget is already on your dashboard.' : `${available.length} available`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close add widget drawer"
            className="deft-icon-button dash-touch-target"
          >
            <X size={16} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-4 pb-6 pt-3">
          {Object.entries(byCategory).map(([cat, widgets]) => (
            <section key={cat} className="mb-5">
              <h3 className="deft-label mb-2 mt-0">{CATEGORY_LABEL[cat] ?? cat}</h3>
              <div className="flex flex-col gap-1.5">
                {widgets.map(w => {
                  const Icon = w.icon;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => onAdd(w.id)}
                      className="flex items-center gap-2.5 rounded-[var(--radius-md)] border border-[var(--ghost-border)] bg-[var(--surface-container)] px-3 py-2.5 text-left hover:border-[var(--outline-variant)] hover:bg-[var(--surface-container-low)]"
                    >
                      <div className="grid h-7 w-7 shrink-0 place-items-center rounded-[var(--radius-sm)] bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]">
                        {Icon ? <Icon size={14} strokeWidth={1.8} /> : <Plus size={14} strokeWidth={1.8} />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-[var(--on-surface)]">{w.title}</div>
                        {w.description && (
                          <div className="mt-0.5 truncate text-[12px] text-[var(--on-surface-variant)]">{w.description}</div>
                        )}
                      </div>
                      <Plus size={14} strokeWidth={1.8} className="shrink-0 text-[var(--outline)]" />
                    </button>
                  );
                })}
              </div>
            </section>
          ))}

          {available.length === 0 && (
            <div className="px-5 py-10 text-center text-[13px] text-[var(--on-surface-variant)]">
              You've added every widget. Remove one from the dashboard to add it again.
            </div>
          )}
        </div>
      </div>
    </>
  );
}
