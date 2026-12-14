'use client';

import { useEffect, useRef } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { ChevronsRightLeft, Plus } from 'lucide-react';
import { StatusMark } from '@/components/status-mark';

type Props = {
  id: string;
  label: string;
  count: number;
  onAdd?: () => void;
  children: React.ReactNode;
  folded: boolean;
  onToggleFold: () => void;
};

const MARK = 'flex-shrink-0 [&_svg]:[stroke-width:2.2]';
const TOOL = 'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-[var(--on-surface-variant)] hover:bg-[var(--surface-container-high)] hover:text-[var(--on-surface)] max-md:h-11 max-md:w-11 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11';

/**
 * One status on the board: 180 to 320px wide, sharing the room with the others, or folded to a 44px strip with its name
 * and count. The strip still takes a dropped card.
 */
export function BoardColumn({ id, label, count, onAdd, children, folded, onToggleFold }: Props) {
  const { setNodeRef, isOver } = useDroppable({ id });
  // Folding swaps one button for the other: the keyboard stays on it, in the board where it was pressed.
  const foldRef = useRef<HTMLButtonElement | null>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (pressed.current) foldRef.current?.focus({ preventScroll: true });
    pressed.current = false;
  }, [folded]);
  const toggle = () => { pressed.current = true; onToggleFold(); };

  if (folded) {
    return (
      <button
        ref={(node) => { setNodeRef(node); foldRef.current = node; }}
        type="button"
        data-column={id}
        data-folded="true"
        onClick={toggle}
        aria-expanded={false}
        aria-label={`Open ${label}, ${count} ${count === 1 ? 'task' : 'tasks'}`}
        className="flex min-h-[160px] w-11 flex-shrink-0 flex-col items-center gap-2.5 rounded-[var(--radius-md)] py-2 text-[12px] font-semibold leading-4 text-[var(--on-surface-variant)] bg-[var(--surface-container-highest)] hover:text-[var(--on-surface)] hover:[background-image:linear-gradient(var(--bg-hover),var(--bg-hover))]"
        style={{
          background: isOver ? 'var(--accent-subtle)' : undefined,
          boxShadow: isOver ? 'inset 0 0 0 2px var(--primary-container)' : undefined,
        }}
      >
        <StatusMark status={id} size={15} decorative className={MARK} />
        <span className="[writing-mode:vertical-rl]">{label}</span>
        <span className="deft-num text-[11px]">{count}</span>
      </button>
    );
  }

  return (
    <section
      ref={setNodeRef}
      data-column={id}
      aria-label={`${label}, ${count} ${count === 1 ? 'task' : 'tasks'}`}
      className="flex min-w-[180px] max-w-[320px] flex-[1_1_180px] flex-col rounded-[var(--radius-xl)]"
      style={{ background: isOver ? 'var(--surface-container-high)' : undefined }}
    >
      <div className="mb-2 flex min-h-7 flex-shrink-0 items-center">
        <StatusMark status={id} size={15} decorative className={`mr-2 ${MARK}${id === 'in_progress' ? ' status-pulse' : ''}`} />
        <h3 className="min-w-0 truncate text-[13px] font-semibold leading-[18px]" style={{ color: 'var(--on-surface)' }} title={label}>
          {label}
        </h3>
        <span className="deft-num ml-2 flex-shrink-0 text-[11px] font-semibold leading-4" style={{ color: 'var(--outline)' }}>
          {count}
        </span>
        <div className="ml-auto flex flex-shrink-0 items-center">
          {onAdd && (
            <button type="button" onClick={onAdd} aria-label={`Add task to ${label}`} title={`Add task to ${label}`} className={`${TOOL} max-md:hidden`}>
              <Plus size={15} aria-hidden="true" />
            </button>
          )}
          <button ref={foldRef} type="button" onClick={toggle} aria-expanded aria-label={`Fold ${label}`} title={`Fold ${label}`} className={TOOL}>
            <ChevronsRightLeft size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* The list's own edge is 8px outside the cards, so their shadows are not cut. */}
      <div className="-mx-2 flex min-h-[60px] flex-1 flex-col gap-2 overflow-y-auto px-2 pb-4">
        {count === 0 && (
          <p className="py-3 text-center text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
            No tasks
          </p>
        )}
        {children}
      </div>
    </section>
  );
}
