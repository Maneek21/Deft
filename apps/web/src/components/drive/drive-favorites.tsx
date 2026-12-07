'use client';

// Favourites on Drive Home and in the Drive listing: the caller's starred
// documents (doc_favorites) and files (drive_file_favorites, only while files
// in drives are on), one list newest star first (lib/drive-home.ts), and the
// star toggle. A star is per person and gives no access: the API lists a
// starred thing only while the caller can still open it.

import { useCallback, useMemo, useState, type JSX } from 'react';
import useSWR from 'swr';
import { Star } from 'lucide-react';
import { api } from '@/lib/api';
import { driveWrite, fetchJson, type WriteOutcome } from '@/lib/drive-actions';
import {
  FAVORITE_DOCUMENTS_KEY, FAVORITE_FILES_KEY, mergeFavorites, starKey, type HomeDocumentDto, type HomeFileDto, type HomeItem, type HomeKind,
} from '@/lib/drive-home';
import { useDriveFilesCapabilities } from './drive-upload';

const favoritePath = (kind: HomeKind, id: string) => (kind === 'document'
  ? `/api/documents/${encodeURIComponent(id)}/favorite`
  : `/api/drive-files/${encodeURIComponent(id)}/favorite`);

export type DriveFavorites = {
  items: HomeItem[];
  /** Both lists have answered (files only when they are on). */
  ready: boolean;
  /** The documents list failed (the files list failing leaves the documents). */
  failed: boolean;
  filesFailed: boolean;
  retry: () => void;
  isStarred: (kind: HomeKind, id: string) => boolean;
  /** Stars or unstars; the button shows the change at once and the lists re-read after the write. */
  toggle: (kind: HomeKind, id: string) => Promise<WriteOutcome>;
};

export function useDriveFavorites(): DriveFavorites {
  const caps = useDriveFilesCapabilities();
  const documents = useSWR<{ documents: HomeDocumentDto[] }>(FAVORITE_DOCUMENTS_KEY, fetchJson, { revalidateOnFocus: true });
  const files = useSWR<{ files: HomeFileDto[] }>(caps.enabled ? FAVORITE_FILES_KEY : null, fetchJson, { revalidateOnFocus: true });
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  const fileRows = caps.enabled ? files.data?.files : undefined;
  const items = useMemo(() => mergeFavorites(documents.data?.documents ?? [], fileRows ?? []), [documents.data, fileRows]);
  const stored = useMemo(() => new Set(items.map((item) => starKey(item.kind, item.id))), [items]);
  const isStarred = useCallback((kind: HomeKind, id: string) => pending.get(starKey(kind, id)) ?? stored.has(starKey(kind, id)), [pending, stored]);
  const { mutate: rereadDocuments } = documents;
  const { mutate: rereadFiles } = files;

  const toggle = useCallback(async (kind: HomeKind, id: string): Promise<WriteOutcome> => {
    const key = starKey(kind, id);
    const next = !(pending.get(key) ?? stored.has(key));
    setPending((current) => new Map(current).set(key, next));
    const outcome = await driveWrite(() => (next ? api.post(favoritePath(kind, id)) : api.delete(favoritePath(kind, id))),
      next ? 'Could not add it to Favourites' : 'Could not remove it from Favourites');
    await Promise.allSettled([kind === 'document' ? rereadDocuments() : rereadFiles()]);
    setPending((current) => {
      const left = new Map(current);
      left.delete(key);
      return left;
    });
    return outcome;
  }, [pending, stored, rereadDocuments, rereadFiles]);

  return {
    items,
    ready: documents.data !== undefined && (!caps.enabled || files.data !== undefined || files.error !== undefined),
    failed: documents.data === undefined && documents.error !== undefined,
    filesFailed: caps.enabled && files.data === undefined && files.error !== undefined,
    retry: () => { void rereadDocuments(); if (caps.enabled) void rereadFiles(); },
    isStarred,
    toggle,
  };
}

/** The star toggle: pressed while the item is a favourite. Its name stays the same either way (aria-pressed says which). */
export function StarButton({ on, name, onToggle, busy }: { on: boolean; name: string; onToggle: () => void; busy?: boolean }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={`Favourite ${name}`}
      title={on ? 'Remove from Favourites' : 'Add to Favourites'}
      disabled={busy}
      data-star=""
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); onToggle(); }}
      className="deft-icon-button relative z-[1] shrink-0"
      style={{ color: on ? 'var(--warning)' : 'var(--outline)' }}
    >
      <Star size={16} strokeWidth={1.5} fill={on ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  );
}
