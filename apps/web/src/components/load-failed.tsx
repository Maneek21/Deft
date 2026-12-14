'use client';

type Props = {
  /** What could not be loaded, as it reads in the sentence: "task rules". */
  what: string;
  /** The server said this person may not see it. */
  refused?: boolean;
  onRetry?: () => void;
  className?: string;
};

/** Stands where a list or a panel would be when it could not be loaded. */
export function LoadFailed({ what, refused = false, onRetry, className = '' }: Props) {
  return (
    <div role="alert" className={`deft-soft-card flex flex-wrap items-center justify-between gap-3 p-4 text-[13px] text-[var(--on-surface)] ${className}`}>
      <span className="min-w-0 [overflow-wrap:anywhere]">{refused ? `You don’t have access to ${what}.` : `Could not load ${what}.`}</span>
      {onRetry && <button type="button" onClick={onRetry} className="deft-btn deft-btn-secondary">Try again</button>}
    </div>
  );
}
