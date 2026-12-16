'use client';

import { Loader2 } from 'lucide-react';

export function AILoadingOverlay({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="deft-menu-surface fixed bottom-6 right-6 z-[200] flex items-center gap-3 px-4 py-3"
    >
      <Loader2 size={16} className="animate-spin" style={{ color: 'var(--primary)' }} aria-hidden="true" />
      <span className="text-[13px]" style={{ color: 'var(--on-surface)' }}>{message}</span>
    </div>
  );
}
