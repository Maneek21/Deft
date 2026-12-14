'use client';

import { AlertTriangle, ArrowLeft, BookOpen, RefreshCw } from 'lucide-react';

export function WikiDetailStateCard({
  status,
  onBack,
  onRetry,
}: {
  status: 'not_found' | 'error';
  onBack: () => void;
  onRetry?: () => void;
}) {
  const isNotFound = status === 'not_found';

  return (
    <div className="flex-1 flex items-center justify-center py-12 px-4">
      <div role={isNotFound ? 'status' : 'alert'} className="deft-soft-card w-full max-w-md space-y-4 p-6 text-center">
        <div
          className="mx-auto w-10 h-10 rounded-full flex items-center justify-center"
          style={{ background: 'var(--surface-container-high)' }}
        >
          {isNotFound ? (
            <BookOpen size={18} style={{ color: 'var(--outline)' }} aria-hidden="true" />
          ) : (
            <AlertTriangle size={18} style={{ color: 'var(--on-surface-variant)' }} aria-hidden="true" />
          )}
        </div>

        <div className="space-y-1.5">
          <h2 className="deft-section-title" style={{ color: 'var(--on-surface)' }}>
            {isNotFound ? 'Page unavailable' : "Couldn't load this page"}
          </h2>
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
            {isNotFound
              ? "This page isn't available. It may have been deleted, or you may not have access."
              : 'Something went wrong while loading this page. Check your connection and try again.'}
          </p>
        </div>

        <div className="flex items-center justify-center gap-2 pt-1">
          {!isNotFound && onRetry && (
            <button type="button" onClick={onRetry} className="deft-btn deft-btn-primary">
              <RefreshCw size={13} aria-hidden="true" />
              Try again
            </button>
          )}
          <button type="button" onClick={onBack} className="deft-btn deft-btn-secondary">
            <ArrowLeft size={13} aria-hidden="true" />
            Back to Knowledge
          </button>
        </div>
      </div>
    </div>
  );
}
