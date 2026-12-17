'use client';

import type { ReactNode } from 'react';
import { Callout } from '@/components/controls/callout';

/**
 * Above a draft that another tab changed (170): the shared warning notice, a soft tint with a 1px line all round and an
 * alert icon, never a bar on one edge. The kept edits and their two actions follow it.
 */
export function RecoveredDraftNotice({ children }: { children: ReactNode }) {
  return (
    <div data-recovered-draft="" className="mb-4 space-y-3 text-sm">
      <Callout tone="warn"><p>This draft changed in another tab. Your edits are kept below.</p></Callout>
      {children}
    </div>
  );
}
