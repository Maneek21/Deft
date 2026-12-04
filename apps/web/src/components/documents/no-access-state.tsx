'use client';

// The document page when the reader can't open the document (DOCS-UI U13,
// Connected Docs B3): the lock, "You don't have access to this document",
// Request access and "Go to Drives". It names no one and nothing of the
// document: the reader can't see who owns or shared it (rule C4).

import { Lock } from 'lucide-react';
import { RequestAccessButton } from './request-access-button';

export function NoAccessState({ documentId }: { documentId: string }) {
  return (
    <div role="alert" className="flex-1 overflow-y-auto p-6">
      <div className="flex h-full flex-col items-center justify-center gap-4 py-20">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl" style={{ background: 'var(--surface-container-high)' }}>
          <Lock size={18} strokeWidth={1.75} style={{ color: 'var(--on-surface-variant)' }} />
        </div>
        <div className="max-w-[320px] text-center">
          <h3 className="text-[16px] font-semibold" style={{ color: 'var(--on-surface)' }}>You don&apos;t have access to this document</h3>
          <p className="mt-1 text-[13px]" style={{ color: 'var(--outline)' }}>Ask for access, or go back to your drives.</p>
        </div>
        <div className="flex flex-col items-center gap-3">
          <RequestAccessButton documentId={documentId} />
          <a href="/drive" className="deft-control inline-flex items-center justify-center px-4 py-2 text-[13px] font-medium text-white"
            style={{ background: 'var(--primary-container)', borderRadius: 'var(--radius-lg)' }}>
            Go to Drives
          </a>
        </div>
      </div>
    </div>
  );
}
