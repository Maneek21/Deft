import { ReactNode } from 'react';

type Props = {
  /** The page's name. A long one wraps. */
  title: string;
  /** One quiet line under the title: what the page is for, a channel's topic, a task count. */
  note?: ReactNode;
  /** On the right of the title; under it where there is no room. One main button at most. */
  actions?: ReactNode;
  /** Below the title: SegmentedTabs for views, or a row of filters. */
  tabs?: ReactNode;
  /** Hides the title and the note on a phone, for a page whose name is already in the bar above it. The actions stay. */
  compact?: boolean;
  /** @deprecated Older names of `note`, `actions` and `tabs`. */
  description?: string;
  /** @deprecated Use `actions`. */
  primary?: ReactNode;
  /** @deprecated Use `tabs`. */
  secondary?: ReactNode;
};

/** The one header pattern: the title, one quiet line, actions on the right, tabs below. */
export function PageHeader({ title, description, primary, secondary, compact, note = description, actions = primary, tabs = secondary }: Props) {
  return (
    <div className="flex flex-col gap-3 px-4 pb-3 pt-2">
      <div className={`${compact && !actions ? 'hidden md:flex' : 'flex'} flex-wrap items-start justify-between gap-x-4 gap-y-2`}>
        {/* 128 px, or its longest word, before the actions go below: a short title and its one button share a line on a phone. */}
        <div className={`${compact ? 'hidden md:block ' : ''}min-w-32 max-w-full flex-1 basis-[min-content]`}>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:break-word]">{title}</h1>
          {note && <p className="mt-1 text-[13px] leading-[18px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{note}</p>}
        </div>
        {actions && <div className="flex min-h-9 max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {tabs && <div className="min-w-0">{tabs}</div>}
    </div>
  );
}
