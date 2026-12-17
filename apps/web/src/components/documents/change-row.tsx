import type { JSX } from 'react';
import { blockText, type ReviewNode } from '@/lib/suggestion-review';
import { CHANGED_SINCE_LONG } from '@/lib/document-copy';

export function ChangeRow({ before, after, conflict, density = 'comfortable' }: {
  before: ReviewNode | null; after: ReviewNode | null; conflict: boolean;
  density?: 'comfortable' | 'compact';
}): JSX.Element {
  return (
    <div className={`min-w-0 space-y-1 leading-relaxed ${density === 'compact' ? 'text-[12px]' : 'text-[13px]'}`}>
      {conflict && <p className="text-[12px]" style={{ color: 'var(--conflict-fg)' }}>{CHANGED_SINCE_LONG}</p>}
      {before && (
        <del className="flex gap-[6px] whitespace-pre-wrap break-words rounded-[4px] px-[6px] py-[2px] no-underline [overflow-wrap:anywhere]"
          style={{ color: 'var(--diff-del-fg)', background: 'var(--diff-del-bg)' }}>
          <span aria-hidden="true" className="shrink-0 font-mono">−</span>
          <span className="min-w-0 line-through"><span className="sr-only">Removed: </span>{blockText(before).trim() || 'An empty block'}</span>
        </del>
      )}
      {after && (
        <ins className="flex gap-[6px] whitespace-pre-wrap break-words rounded-[4px] px-[6px] py-[2px] no-underline [overflow-wrap:anywhere]"
          style={{ color: 'var(--diff-ins-fg)', background: 'var(--diff-ins-bg)' }}>
          <span aria-hidden="true" className="shrink-0 font-mono">+</span>
          <span className="min-w-0 underline decoration-1 underline-offset-2"><span className="sr-only">Added: </span>{blockText(after).trim() || 'An empty block'}</span>
        </ins>
      )}
    </div>
  );
}
