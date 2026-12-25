'use client';
import { useCallback, useMemo, useState, useEffect } from 'react';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { onConnectionReturn } from '@/lib/connection-return';
import { getSocket } from '@/lib/socket';
import { createCoalescedRefresh } from '@/lib/task-agent-progress';
import { formatShortDate } from '@/lib/time';
import { Bookmark, X, Hash, Paperclip } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { stripHtml } from '@/lib/strip-html';
import { savedFilesLabel, type SavedFile } from '@/lib/saved-message-files';
import { ChatLoadError } from './chat-load-error';
import { EmptyState } from './empty-state';
import { AppDialog } from './overlay-primitives';

type SavedMessage = {
  id: string;
  message_id: string;
  space_id: string;
  /** The message whose thread it is a reply in, if it is one. */
  parent_id?: string | null;
  message_content: string;
  message_created_at: string;
  author_name: string;
  space_name: string;
  files?: SavedFile[];
  created_at: string;
};

export function SavedMessages({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<SavedMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const router = useRouter();

  // In the background the shown list stays as it is until the answer is there, also when it fails.
  const load = useCallback(async (background = false) => {
    if (!background) setLoading(true);
    const res = await api.get('/api/bookmarks').catch(() => null);
    const saved = res?.ok ? await res.json().catch(() => null) : null;
    if (saved || !background) setLoadFailed(!saved);
    if (saved) setItems(saved);
    if (!background) setLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Saved, or taken out of Saved, at the message or in another window.
  const refresh = useMemo(() => createCoalescedRefresh(() => load(true)), [load]);
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onChanged = ({ message_id: id, saved }: { message_id: string; saved: boolean }) => {
      if (!saved) setItems((now) => now.filter((item) => item.message_id !== id));
      void refresh();
    };
    socket.on('bookmark:changed', onChanged);
    const stop = onConnectionReturn(socket, () => { void refresh(); });
    return () => { socket.off('bookmark:changed', onChanged); stop(); };
  }, [refresh]);

  const handleRemove = async (messageId: string) => {
    const { done } = await tryChatWrite(() => api.delete(`/api/bookmarks/${messageId}`));
    setRemoveFailed(!done);
    if (done) setItems(prev => prev.filter(i => i.message_id !== messageId));
  };

  const handleJump = (item: SavedMessage) => {
    router.push(`/chat?space=${item.space_id}&message=${item.message_id}${item.parent_id ? `&thread=${item.parent_id}` : ''}`);
    onClose();
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Saved messages"
      description={items.length > 0 ? `${items.length} ${items.length === 1 ? 'message' : 'messages'}` : undefined}
      width={480}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    >
      {loading ? (
        <p className="py-12 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
      ) : loadFailed ? (
        <ChatLoadError message="Could not load your saved messages." onRetry={() => { void load(); }} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Bookmark size={20} strokeWidth={1.5} />}
          title="No saved messages yet"
          description="Hover over a message and click the bookmark icon to save it here."
        />
      ) : (
        <>
          {removeFailed && <p role="alert" className="mb-2 text-[13px]" style={{ color: 'var(--danger)' }}>Couldn&apos;t remove the message. Try again.</p>}
          <ul className="-mx-3">
            {items.map(item => {
              const text = stripHtml(item.message_content).replace(/\[\[file:[^\]]+\]\]/g, '').trim();
              return (
                <li key={item.id} className="flex items-start gap-1">
                  <button type="button" onClick={() => handleJump(item)} className="deft-list-row min-w-0 flex-1 text-left">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate text-[13px] font-semibold">{item.author_name}</span>
                      <span className="flex min-w-0 items-center gap-0.5 text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                        <Hash size={12} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" />
                        <span className="truncate">{item.space_name}</span>
                      </span>
                      <span className="deft-num flex-shrink-0 text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                        {formatShortDate(item.message_created_at)}
                      </span>
                    </span>
                    <span className="line-clamp-2 text-[14px] leading-5 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                      {text.slice(0, 200)}{text.length > 200 ? '…' : ''}
                    </span>
                    {item.files && item.files.length > 0 && (
                      <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
                        <Paperclip size={12} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" />
                        <span className="truncate">{savedFilesLabel(item.files)}</span>
                      </span>
                    )}
                  </button>
                  <button type="button" onClick={() => { void handleRemove(item.message_id); }} aria-label="Remove from saved" title="Remove from saved" className="deft-icon-button mt-1 flex-shrink-0">
                    <X size={14} strokeWidth={1.5} />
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
