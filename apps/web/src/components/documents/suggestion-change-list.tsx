'use client';

import { useId, useState, type JSX } from 'react';
import { Checkbox } from '@/components/controls/checkbox';
import { CHANGE_NEW, CHANGE_REMOVED, SUGGESTED_CHANGES } from '@/lib/document-copy';
import { blockText, reviewModel, type SuggestionReview } from '@/lib/suggestion-review';
import { ChangeRow } from './change-row';

/** A change named by its text (the proposed text, or the removed one), cut short for a control's name. */
function changeName(block: SuggestionReview['blocks'][number]): string {
  const text = blockText(block.after ?? block.before).replace(/\s+/g, ' ').trim() || 'An empty block';
  return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
}

export function SuggestionChangeList({ blocks, selected, onToggle, onActivate, activeIndex, density, limit, disabled, numbered = true }: {
  blocks: SuggestionReview['blocks']; selected: ReadonlySet<string>;
  onToggle?: (blockId: string) => void;
  onActivate?: (index: number, blockId: string) => void;
  activeIndex?: number | null; density: 'comfortable' | 'compact'; limit?: number; disabled?: boolean;
  /**
   * Show each change's number (the document's review panel and sheet). False on the approval card (polish2 r1, review
   * I2): it has no document to place its changes in, so a number there could disagree with the document's; each
   * change is named by its text instead.
   */
  numbered?: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const idPrefix = useId();
  // reviewModel reads only blocks and the selection; keep the existing review contract intact.
  const rows = reviewModel({ blocks } as SuggestionReview, new Set(selected));
  const visible = expanded || limit === undefined ? blocks : blocks.slice(0, Math.max(0, limit));
  const remaining = blocks.length - visible.length;
  return <>
    <ol aria-label={SUGGESTED_CHANGES} className="min-w-0">
      {visible.map((block, index) => {
        const activate = onActivate && !disabled ? () => onActivate(index, block.block_id) : undefined;
        // The change itself is the activation target (final review M3): a role="button" beside the checkbox, never
        // around it, so the list item stays a list item, ticking never scrolls or pulses, and Enter or Space shows it.
        // Its name says what it does; the change's text, presentational inside a button, stays its description.
        const contentId = `${idPrefix}-change-${index}`;
        // Polish3 P18: on touch, deft-change-row and deft-change-check (globals.css) trim the gutter before the checkbox.
        return <li key={block.block_id} data-density={density}
          className={`deft-change-row flex min-w-0 gap-[10px] ${density === 'compact' ? 'px-0 py-[8px]' : 'px-[16px] py-[12px]'}`}
          style={{ background: activeIndex === index ? 'var(--bg-hover)' : undefined }}>
          {onToggle && <span className="deft-change-check" onClick={event => event.stopPropagation()}>
            <Checkbox checked={selected.has(block.block_id)} onChange={() => onToggle(block.block_id)}
              ariaLabel={numbered ? `Include change ${index + 1}` : `Include change: ${changeName(block)}`} disabled={disabled}/>
          </span>}
          <div className={`flex min-w-0 flex-1 gap-[10px] ${activate ? 'cursor-pointer' : ''}`}
            role={onActivate ? 'button' : undefined}
            tabIndex={activate ? 0 : undefined}
            aria-disabled={onActivate && disabled ? true : undefined}
            aria-label={onActivate ? `Show change ${index + 1} in the document` : undefined}
            aria-describedby={onActivate ? contentId : undefined}
            onClick={activate}
            onKeyDown={activate ? event => {
              if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
                event.preventDefault();
                activate();
              }
            } : undefined}>
            {numbered && <span aria-hidden="true" data-change-number="" className="flex h-[19px] w-[19px] shrink-0 items-center justify-center rounded-[6px] bg-[var(--surface-container-high)] text-[11px]">{index + 1}</span>}
            <div id={contentId} className="min-w-0 flex-1">
              {rows[index]!.state !== 'changed' && <p className="mb-1 text-[11px] font-semibold text-[var(--on-surface-variant)]">
                {rows[index]!.state === 'added' ? CHANGE_NEW : CHANGE_REMOVED}
              </p>}
              <ChangeRow before={block.before} after={block.after} conflict={block.conflict} density={density}/>
            </div>
          </div>
        </li>;
      })}
    </ol>
    {remaining > 0 && <button type="button" className="deft-btn deft-btn-sm deft-btn-ghost" disabled={disabled}
      onClick={() => setExpanded(true)}>Show {remaining} more</button>}
  </>;
}
