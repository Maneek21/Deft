'use client';

import { useState, type JSX } from 'react';
import { Checkbox } from '@/components/controls/checkbox';
import { CHANGE_NEW, CHANGE_REMOVED, SUGGESTED_CHANGES } from '@/lib/document-copy';
import { reviewModel, type SuggestionReview } from '@/lib/suggestion-review';
import { ChangeRow } from './change-row';

export function SuggestionChangeList({ blocks, selected, onToggle, onActivate, activeIndex, density, limit, disabled }: {
  blocks: SuggestionReview['blocks']; selected: ReadonlySet<string>;
  onToggle?: (blockId: string) => void;
  onActivate?: (index: number, blockId: string) => void;
  activeIndex?: number | null; density: 'comfortable' | 'compact'; limit?: number; disabled?: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  // reviewModel reads only blocks and the selection; keep the existing review contract intact.
  const rows = reviewModel({ blocks } as SuggestionReview, new Set(selected));
  const visible = expanded || limit === undefined ? blocks : blocks.slice(0, Math.max(0, limit));
  const remaining = blocks.length - visible.length;
  return <>
    <ol aria-label={SUGGESTED_CHANGES} className="min-w-0">
      {visible.map((block, index) => (
        <li key={block.block_id}
          className={`flex min-w-0 gap-[10px] ${density === 'compact' ? 'px-0 py-[8px]' : 'px-[16px] py-[12px]'}`}
          style={{ background: activeIndex === index ? 'var(--bg-hover)' : undefined }}
          tabIndex={onActivate && !disabled ? 0 : undefined}
          aria-label={onActivate ? `Show change ${index + 1} in the document` : undefined}
          onClick={onActivate && !disabled ? () => onActivate(index, block.block_id) : undefined}
          onKeyDown={onActivate && !disabled ? event => {
            if (event.key === 'Enter' && event.target === event.currentTarget) {
              event.preventDefault();
              onActivate(index, block.block_id);
            }
          } : undefined}>
          {onToggle && <span onClick={event => event.stopPropagation()}>
            <Checkbox checked={selected.has(block.block_id)} onChange={() => onToggle(block.block_id)}
              ariaLabel={`Include change ${index + 1}`} disabled={disabled}/>
          </span>}
          <span aria-hidden="true" className="flex h-[19px] w-[19px] shrink-0 items-center justify-center rounded-[6px] bg-[var(--surface-container-high)] text-[11px]">{index + 1}</span>
          <div className="min-w-0 flex-1">
            {rows[index]!.state !== 'changed' && <p className="mb-1 text-[11px] font-semibold text-[var(--on-surface-variant)]">
              {rows[index]!.state === 'added' ? CHANGE_NEW : CHANGE_REMOVED}
            </p>}
            <ChangeRow before={block.before} after={block.after} conflict={block.conflict} density={density}/>
          </div>
        </li>
      ))}
    </ol>
    {remaining > 0 && <button type="button" className="deft-btn deft-btn-sm deft-btn-ghost" disabled={disabled}
      onClick={() => setExpanded(true)}>Show {remaining} more</button>}
  </>;
}
