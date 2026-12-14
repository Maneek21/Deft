'use client';
import { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { getSocket } from '@/lib/socket';
import { formatShortDate } from '@/lib/time';
import { Pin, ChevronDown } from 'lucide-react';
import { stripHtml } from '@/lib/strip-html';
import { useOverlayDismiss } from './overlay-primitives';

type PinnedMessage = {
  id: string;
  message_id: string;
  content: string;
  author_name: string;
  created_at: string;
  pinned_at: string;
};

type Props = { spaceId: string };

export function PinnedBar({ spaceId }: Props) {
  const [pins, setPins] = useState<PinnedMessage[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unpinFailed, setUnpinFailed] = useState(false);
  const [dropdownPos, setDropdownPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const loadPins = async () => {
    try {
      const res = await api.get(`/api/spaces/${spaceId}/pins`);
      if (res.ok) setPins(await res.json());
    } catch {}
    setLoading(false);
  };

  useEffect(() => { loadPins(); }, [spaceId]);
  useEffect(() => { setUnpinFailed(false); }, [spaceId, expanded]);

  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const handler = () => loadPins();
    socket.on('pins:updated', handler);
    return () => { socket.off('pins:updated', handler); };
  }, [spaceId]);

  useLayoutEffect(() => {
    if (expanded && barRef.current) {
      const rect = barRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom, left: rect.left, width: rect.width });
    }
  }, [expanded]);

  useOverlayDismiss({ open: expanded, onClose: () => setExpanded(false), refs: [barRef, dropdownRef] });

  const handleUnpin = async (messageId: string) => {
    const { done } = await tryChatWrite(() => api.delete(`/api/spaces/${spaceId}/pins/${messageId}`));
    setUnpinFailed(!done);
    if (!done) return;
    setPins(prev => prev.filter(p => p.message_id !== messageId));
    if (pins.length <= 1) setExpanded(false);
  };

  if (loading || pins.length === 0) return null;

  const latest = pins[0]!;
  const plainContent = stripHtml(latest.content).replace(/\[\[file:[^\]]+\]\]/g, '').trim();

  return (
    <>
      {/* Pinned bar — one step up from chat bg, minimal and clean */}
      <div ref={barRef} className="flex-shrink-0 pinned-bar">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          className="deft-control flex min-h-9 w-full items-center gap-2 px-3 text-left focus-visible:!outline-offset-[-2px] md:px-5"
        >
          <Pin size={14} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--primary)' }} />
          <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span className="font-medium" style={{ color: 'var(--on-surface)' }}>{latest.author_name}</span>
            <span className="mx-1" style={{ color: 'var(--outline)' }}>·</span>
            {plainContent.slice(0, 80)}
          </span>
          {pins.length > 1 && (
            <span className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>
              +{pins.length - 1}
            </span>
          )}
          <ChevronDown
            size={14} strokeWidth={1.5} aria-hidden="true"
            className={`flex-shrink-0 transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`}
            style={{ color: 'var(--outline)' }}
          />
        </button>
      </div>

      {/* Dropdown — same tone as the bar, feels like it expands from it */}
      {expanded && dropdownPos && (
        <div
          ref={dropdownRef}
          className="pinned-dropdown fixed z-50 max-h-[320px] overflow-y-auto rounded-b-[var(--radius-md)]"
          style={{
            top: dropdownPos.top,
            left: dropdownPos.left,
            width: dropdownPos.width,
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          {unpinFailed && (
            <div role="alert" className="px-3 pt-3 text-[13px] md:px-5" style={{ color: 'var(--danger)' }}>
              Couldn&apos;t unpin the message. Try again.
            </div>
          )}
          {pins.map((pin) => {
            const text = stripHtml(pin.content).replace(/\[\[file:[^\]]+\]\]/g, '').trim();
            return (
              <div
                key={pin.id}
                className="pinned-dropdown-item flex gap-3 px-3 py-3 md:px-5"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                      {pin.author_name}
                    </span>
                    <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--outline)' }}>
                      {formatShortDate(pin.created_at)}
                    </span>
                  </div>
                  <p className="text-[14px] leading-[21px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                    {text.slice(0, 200)}{text.length > 200 ? '…' : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { void handleUnpin(pin.message_id); }}
                  className="deft-btn deft-btn-sm deft-btn-ghost flex-shrink-0 self-start"
                >
                  Unpin
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
