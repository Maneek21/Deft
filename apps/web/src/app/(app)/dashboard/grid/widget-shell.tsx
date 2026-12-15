'use client';

/**
 * WidgetShell — the frame around every widget.
 *
 * In edit mode the header becomes a drag handle (class `.widget-drag-handle`,
 * matched by DashboardGrid's `draggableHandle`) and the "View →" link is
 * swapped for a remove button.
 */
import Link from 'next/link';
import { HeaderSlot } from '../lib/header-slot';
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { GripVertical, X } from 'lucide-react';

export class WidgetErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(_error: unknown) {
    // Isolated per-widget failure; sibling widgets continue rendering normally.
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="px-1 py-4 text-center text-[13px] leading-[18px] text-[var(--on-surface-variant)]"
        >
          This widget couldn’t load.
        </div>
      );
    }
    return this.props.children;
  }
}

/** Content that scrolls and holds nothing to focus can only be reached by keyboard if it takes the focus itself. */
export function needsKeyboardScroll(node: HTMLElement): boolean {
  return node.scrollHeight > node.clientHeight + 1 && !node.querySelector('a[href], button, input, select, textarea, [tabindex]');
}

export type WidgetShellProps = {
  title: string;
  count?: number;
  href?: string;
  children: ReactNode;
  editMode?: boolean;
  onRemove?: () => void;
  /** In a single column the card is as tall as what is in it, up to this height, which it then scrolls inside. */
  maxHeight?: number;
};

export function WidgetShell({
  title, count, href, children, editMode = false, onRemove, maxHeight,
}: WidgetShellProps) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const node = body.current;
    if (!node) return;
    const check = () => setScrolls(needsKeyboardScroll(node));
    check();
    const size = new ResizeObserver(check);
    size.observe(node);
    // What is in the card arrives and changes after it.
    const content = new MutationObserver(check);
    content.observe(node, { childList: true, subtree: true, characterData: true });
    return () => { size.disconnect(); content.disconnect(); };
  }, []);
  const stop = scrolls && !editMode;
  return (
    <div
      className={`widget-shell deft-soft-card flex min-h-0 w-full flex-col overflow-hidden px-[18px] pb-4 pt-4 ${maxHeight ? '' : 'h-full'}`}
      data-edit={editMode || undefined}
      style={editMode ? { borderStyle: 'dashed', borderColor: 'var(--outline-variant)' } : maxHeight ? { maxHeight } : undefined}
    >
      <header
        className={`mb-3.5 flex items-center gap-2${editMode ? ' widget-drag-handle cursor-grab select-none' : ''}`}
      >
        {editMode && (
          <GripVertical size={14} strokeWidth={1.8} aria-hidden="true" className="-ml-0.5 shrink-0 text-[var(--outline)]" />
        )}
        <h3 className="deft-section-title m-0 min-w-0 truncate text-[var(--on-surface)]">{title}</h3>
        {typeof count === 'number' && count > 0 && <span className="deft-count">{count}</span>}
        {!editMode && <span ref={setSlot} className="flex min-w-0 items-center" />}
        <span className="flex-1" />
        {editMode ? (
          onRemove && (
            <button
              type="button"
              onClick={onRemove}
              onMouseDown={e => e.stopPropagation()}
              aria-label={`Remove ${title} widget`}
              data-remove-widget
              title="Remove widget"
              className="deft-icon-button dash-touch-target -my-3 hover:text-[var(--danger)]"
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          )
        ) : href ? (
          <Link
            href={href}
            aria-label={`View ${title}`}
            className="dash-touch-target -my-3 shrink-0 text-[12px] font-medium leading-4 text-[var(--outline)] no-underline hover:text-[var(--on-surface)]"
          >
            View →
          </Link>
        ) : null}
      </header>
      <div
        // The margin and padding leave the focus ring of a control at the edge inside the scroll area.
        className="-m-1 min-h-0 flex-1 overflow-auto p-1"
        ref={body}
        tabIndex={stop ? 0 : undefined}
        role={stop ? 'group' : undefined}
        aria-label={stop ? title : undefined}
        inert={editMode || undefined}
        style={{
          pointerEvents: editMode ? 'none' : undefined,
          opacity: editMode ? 0.7 : 1,
        }}
      >
        <HeaderSlot.Provider value={editMode ? null : slot}>
          <WidgetErrorBoundary>{children}</WidgetErrorBoundary>
        </HeaderSlot.Provider>
      </div>
    </div>
  );
}
