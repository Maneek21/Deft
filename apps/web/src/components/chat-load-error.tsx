'use client';

/** Inline notice for a chat read that failed, with a retry. Not an empty state. */
export function ChatLoadError({
  message,
  onRetry,
  retrying = false,
}: {
  message: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  return (
    <div
      role="alert"
      className="mx-2 my-3 flex items-center justify-between gap-3 rounded-[var(--radius-md)] px-3 py-2 text-[13px]"
      style={{ background: 'var(--surface-container)', color: 'var(--on-surface)', border: '1px solid var(--ghost-border)' }}
    >
      <span>{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          aria-busy={retrying}
          className="deft-btn deft-btn-sm deft-btn-secondary"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}
