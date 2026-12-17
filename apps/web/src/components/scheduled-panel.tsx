'use client';
import { useCallback, useState, useEffect } from 'react';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { formatDateTime } from '@/lib/time';
import { X, Clock, Trash2 } from 'lucide-react';
import { stripHtml } from '@/lib/strip-html';
import { ChatLoadError } from './chat-load-error';
import { EmptyState } from './empty-state';
import { AppDialog } from './overlay-primitives';

type ScheduledMsg = {
  id: string;
  content: string;
  scheduled_for: string;
  status: string;
};

type Props = { onClose: () => void };

export function ScheduledPanel({ onClose }: Props) {
  const [items, setItems] = useState<ScheduledMsg[]>([]);
  const [loading, setLoading] = useState(true);

  const [loadFailed, setLoadFailed] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await api.get('/api/scheduled-messages').catch(() => null);
    const scheduled = res?.ok ? await res.json().catch(() => null) : null;
    setLoadFailed(!scheduled);
    if (scheduled) setItems(scheduled);
    setLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const handleCancel = async (id: string) => {
    const { done } = await tryChatWrite(() => api.delete(`/api/scheduled-messages/${id}`));
    setCancelFailed(!done);
    if (done) setItems(prev => prev.filter(i => i.id !== id));
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Scheduled messages"
      width={420}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    >
      {loading ? (
        <p className="py-12 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
      ) : loadFailed ? (
        <ChatLoadError message="Could not load your scheduled messages." onRetry={() => { void load(); }} />
      ) : items.length === 0 ? (
        <EmptyState icon={<Clock size={20} strokeWidth={1.5} />} title="No scheduled messages" description="Choose a later time beside Send, and the message waits here until then." />
      ) : (
        <>
          {cancelFailed && <p role="alert" className="mb-2 text-[13px]" style={{ color: 'var(--danger)' }}>Couldn&apos;t cancel the message. Try again.</p>}
          <ul>
            {items.map(item => {
              const text = stripHtml(item.content).slice(0, 80);
              return (
                <li key={item.id} className="flex items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] leading-5" style={{ color: 'var(--on-surface)' }}>{text}</p>
                    <p className="deft-num text-[12px] leading-4" style={{ color: 'var(--outline)' }}>{formatDateTime(item.scheduled_for)}</p>
                  </div>
                  <button type="button" onClick={() => { void handleCancel(item.id); }} aria-label={`Cancel scheduled message: ${text}`} title="Cancel" className="deft-icon-button flex-shrink-0">
                    <Trash2 size={14} strokeWidth={1.5} />
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </AppDialog>
  );
}
