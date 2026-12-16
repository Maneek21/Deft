'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Hash, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';
import { browsePublicSpacesPath, joinPublicSpacePath, type BrowsableSpace } from '@/lib/public-spaces';
import { AppDialog } from './overlay-primitives';

type Props = {
  onClose: () => void;
  onOpenSpace: (id: string) => void;
};

export function BrowseSpacesModal({ onClose, onOpenSpace }: Props) {
  const [query, setQuery] = useState('');
  const [spaces, setSpaces] = useState<BrowsableSpace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const { refreshSpaces } = useChatContext();
  const router = useRouter();

  // Opens a space the viewer has not joined, read-only (the chat page shows the preview).
  const view = (id: string) => {
    router.push(`/chat?space=${encodeURIComponent(id)}`);
    onClose();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await api.get(browsePublicSpacesPath(query));
        const body = res.ok ? await res.json() : null;
        if (!active) return;
        setError(body ? null : 'Could not load spaces.');
        setSpaces(body?.spaces ?? []);
      } catch {
        if (active) setError('Could not load spaces.');
      } finally {
        if (active) setLoading(false);
      }
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [query]);

  const open = (id: string) => {
    onOpenSpace(id);
    onClose();
  };

  const join = async (space: BrowsableSpace) => {
    setJoiningId(space.id);
    setError(null);
    try {
      const res = await api.post(joinPublicSpacePath(space.id));
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (mountedRef.current) setError(data.error || 'Could not join this space.');
        return;
      }
      refreshSpaces();
      // A dismissed dialog does not navigate later.
      if (mountedRef.current) open(space.id);
    } catch {
      if (mountedRef.current) setError('Could not join this space. Check your connection and try again.');
    } finally {
      if (mountedRef.current) setJoiningId(null);
    }
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Browse spaces"
      description="Public spaces in this workspace. You can read one before joining; join it to post."
      width={480}
      initialFocusRef={searchRef}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    >
      <div className="relative">
        <Search size={14} strokeWidth={1.5} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--outline)' }} />
        <input
          ref={searchRef}
          type="text"
          value={query}
          maxLength={100}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search public spaces"
          aria-label="Search public spaces"
          className="deft-input"
          style={{ paddingLeft: 34 }}
        />
      </div>
      {error && <p role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--danger)' }}>{error}</p>}
      <div className="mt-2">
        {loading && spaces.length === 0 ? (
          <p className="py-6 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
        ) : spaces.length === 0 ? !error && (
          <p className="py-6 text-center text-[13px]" style={{ color: 'var(--outline)' }}>
            {query.trim() ? 'No public spaces match your search.' : 'No public spaces yet.'}
          </p>
        ) : (
          spaces.map((space) => (
            <div key={space.id} className="flex items-center gap-2 py-2">
              <Hash size={16} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <div className="flex-1 min-w-0">
                <p className="truncate text-[14px] font-medium leading-5" style={{ color: 'var(--on-surface)' }} title={space.name}>{space.name}</p>
                <p className="truncate text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                  {space.member_count} {space.member_count === 1 ? 'member' : 'members'}
                  {space.topic || space.description ? ` · ${space.topic || space.description}` : ''}
                </p>
              </div>
              {space.is_member ? (
                <button
                  type="button"
                  onClick={() => open(space.id)}
                  aria-label={`Open ${space.name}`}
                  className="deft-btn deft-btn-sm deft-btn-secondary"
                >
                  Open
                </button>
              ) : (
                <>
                <button
                  type="button"
                  onClick={() => view(space.id)}
                  aria-label={`View ${space.name} without joining`}
                  className="deft-btn deft-btn-sm deft-btn-ghost"
                >
                  View
                </button>
                <button
                  type="button"
                  onClick={() => join(space)}
                  disabled={joiningId !== null}
                  aria-label={`Join ${space.name}`}
                  aria-busy={joiningId === space.id}
                  className="deft-btn deft-btn-sm deft-btn-secondary"
                >
                  {joiningId === space.id ? 'Joining…' : 'Join'}
                </button>
                </>
              )}
            </div>
          ))
        )}
      </div>
    </AppDialog>
  );
}
