'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { Bell, ChevronRight } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AttentionRow } from '@/components/attention-row';
import { useAttention } from '@/hooks/use-attention';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';

export function NotificationPanel({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const {
    items,
    counts,
    isLoading,
    refresh,
    markSeen,
    acknowledge,
    resolve,
    snooze,
    markAllSeen,
  } = useAttention({ lane: 'needs_you', state: 'open', limit: 12 });

  useEffect(() => {
    // A box that a card opens lies over the panel and answers for itself: a press in it, or Escape, is not for the
    // panel. The box may be gone before the panel hears of it, so this is asked first, while the event comes down.
    let forBox = false;
    const noteBox = () => { forBox = document.querySelector('[aria-modal="true"]') !== null; };
    const handlePointer = (event: MouseEvent) => {
      if (forBox) return;
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !forBox) onClose();
    };
    document.addEventListener('pointerdown', noteBox, true);
    document.addEventListener('keydown', noteBox, true);
    document.addEventListener('mousedown', handlePointer);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', noteBox, true);
      document.removeEventListener('keydown', noteBox, true);
      document.removeEventListener('mousedown', handlePointer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const { decide, retainedFor } = useRetainedApprovalFailures();
  const failedApprovals = retainedFor('needs_you', items.flatMap((item) => (item.approval ? [item.approval] : [])));

  // Its receipt, or the reason it failed, stays on screen after the refresh drops it.
  const mutateApproval = (card: AgentAction, action: 'approve' | 'reject') => decide('needs_you', card, action, refresh);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Needs your attention"
      className="fixed bottom-0 left-0 right-0 z-[90] flex max-h-[70vh] flex-col overflow-hidden rounded-t-2xl md:absolute md:bottom-auto md:left-auto md:right-0 md:top-full md:mt-2 md:max-h-[540px] md:w-[380px] md:rounded-xl"
      style={{ background: 'var(--surface-container-highest)', boxShadow: 'var(--glass-shadow)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-3" style={{ borderColor: 'var(--border)' }}>
        <div>
          <p className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>Needs you</p>
          <p className="text-[11px]" style={{ color: 'var(--muted)' }}>{counts.needs_you.count} open</p>
        </div>
        <button type="button" onClick={() => void markAllSeen('needs_you')} disabled={counts.needs_you.unseen === 0} className="deft-pill min-h-[30px] disabled:opacity-45">
          Mark seen
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3">
        {isLoading ? (
          <p className="py-10 text-center text-[12px]" style={{ color: 'var(--muted)' }}>Loading...</p>
        ) : items.length === 0 && failedApprovals.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12" style={{ color: 'var(--muted)' }}>
            <Bell size={22} strokeWidth={1.5} />
            <span className="text-[13px]">Nothing is waiting on you.</span>
          </div>
        ) : <>{failedApprovals.map((action) => (
          <div key={action.id} className="py-2">
            <AgentActionCard action={action} variant="compact" onApprove={() => undefined} onReject={() => undefined} />
          </div>
        ))}{items.map((item) => {
          if (item.kind === 'approval' && item.approval) {
            // What was decided here stands above; this row is an older read of it.
            if (failedApprovals.some((kept) => kept.id === item.approval!.id)) return null;
            const action: AgentAction = actionFromApproval(item);
            return (
              <div key={item.id} className="py-2">
                <AgentActionCard
                  action={action}
                  variant="compact"
                  onApprove={() => mutateApproval(action, 'approve')}
                  onReject={() => mutateApproval(action, 'reject')}
                />
              </div>
            );
          }
          return (
            <AttentionRow
              key={item.id}
              item={item}
              onSeen={() => { void markSeen(item.id); }}
              onAcknowledge={() => { void acknowledge(item.id); }}
              onResolve={() => { void resolve(item.id); }}
              onSnooze={() => { void snooze(item.id, new Date(Date.now() + 60 * 60 * 1000)); }}
            />
          );
        })}</>}
      </div>

      <Link href="/inbox" onClick={onClose} className="flex shrink-0 items-center justify-center gap-1 border-t px-4 py-2.5 text-[12px] font-medium" style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}>
        Open Inbox <ChevronRight size={13} />
      </Link>
    </div>
  );
}
