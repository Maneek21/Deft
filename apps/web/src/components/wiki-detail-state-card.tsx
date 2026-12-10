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
      <div
        role={isNotFound ? 'status' : 'alert'}
        className="w-full max-w-md rounded-xl p-6 text-center space-y-4"
        style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border-default)' }}
      >
        <div
          className="mx-auto w-10 h-10 rounded-full flex items-center justify-center"
          style={{ background: 'var(--surface-container)', border: '1px solid var(--border-default)' }}
        >
          {isNotFound ? (
            <BookOpen size={18} style={{ color: 'var(--text-tertiary)' }} />
          ) : (
            <AlertTriangle size={18} style={{ color: 'var(--text-secondary)' }} />
          )}
        </div>

        <div className="space-y-1.5">
          <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {isNotFound ? 'Page unavailable' : "Couldn't load this page"}
          </h2>
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {isNotFound
              ? "This page isn't available. It may have been deleted, or you may not have access."
              : 'Something went wrong while loading this page. Check your connection and try again.'}
          </p>
        </div>

        <div className="flex items-center justify-center gap-2 pt-1">
          {!isNotFound && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-[12px] font-medium"
              style={{ background: 'var(--accent-fill)', color: 'white' }}
            >
              <RefreshCw size={13} />
              Try again
            </button>
          )}
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-[12px] font-medium"
            style={{
              background: 'var(--surface-container)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-default)',
            }}
          >
            <ArrowLeft size={13} />
            Back to Knowledge
          </button>
        </div>
      </div>
    </div>
  );
}
