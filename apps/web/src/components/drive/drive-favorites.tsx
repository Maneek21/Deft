'use client';

// Favourites on Drive Home and in the Drive listing: the caller's starred
// documents (doc_favorites) and files (drive_file_favorites, only while files
// in drives are on), one list newest star first (lib/drive-home.ts), and the
// star toggle. A star is per person and gives no access: the API lists a
// starred thing only while the caller can still open it.
//
// Whether something is starred is known only from those lists, so it is
// unknown (null) while a list loads or after it fails, and every star control
// waits for it. Each list holds at most HOME_LIST_LIMIT stars; past that,
// a thing missing from the list counts as not starred, which is safe: starring
// it again moves its star to the top (the API refreshes the star's time), so
// it then shows as starred. One write per thing at a time: its controls are
// busy until the write and the re-read finish.

import { useCallback, useMemo, useRef, useState, type JSX } from 'react';
import useSWR from 'swr';
import { Star } from 'lucide-react';
import { api } from '@/lib/api';
import { driveWrite, fetchJson, type WriteOutcome } from '@/lib/drive-actions';
import {
  FAVORITE_DOCUMENTS_KEY, FAVORITE_FILES_KEY, HOME_LIST_LIMIT, mergeFavorites, starKey, type HomeDocumentDto, type HomeFileDto, type HomeItem, type HomeKind,
} from '@/lib/drive-home';
import { useDriveFilesCapabilities } from './drive-upload';

const favoritePath = (kind: HomeKind, id: string) => (kind === 'document'
  ? `/api/documents/${encodeURIComponent(id)}/favorite`
  : `/api/drive-files/${encodeURIComponent(id)}/favorite`);

export type DriveFavorites = {
  items: HomeItem[];
  /** One of the lists is as long as the API lets it be, so older stars can be missing. */
  full: boolean;
  /** Both lists have answered (files only when they are on). */
  ready: boolean;
  /** The documents list failed (the files list failing leaves the documents). */
  failed: boolean;
  filesFailed: boolean;
  retry: () => void;
  /** True or false, or null while it can't be known (its list is loading or failed, or files are off). */
  isStarred: (kind: HomeKind, id: string) => boolean | null;
  /** A star write for this thing is under way. */
  isBusy: (kind: HomeKind, id: string) => boolean;
  /**
   * Stars or unstars; the control shows the change at once and the lists re-read after the write. While the state
   * is unknown it does nothing and says so; while another write for the same thing is under way it does nothing.
   */
  toggle: (kind: HomeKind, id: string) => Promise<WriteOutcome>;
};

const WAIT: WriteOutcome = { ok: false, status: null, message: 'Favourites are still loading. Try again in a moment.' };
/** A click while the same thing's write is under way: nothing to report, the first write's outcome will be. */
const ALREADY: WriteOutcome = { ok: true, body: null };

export function useDriveFavorites(): DriveFavorites {
  const caps = useDriveFilesCapabilities();
  const documents = useSWR<{ documents: HomeDocumentDto[] }>(FAVORITE_DOCUMENTS_KEY, fetchJson, { revalidateOnFocus: true });
  const files = useSWR<{ files: HomeFileDto[] }>(caps.enabled ? FAVORITE_FILES_KEY : null, fetchJson, { revalidateOnFocus: true });
  /** The state each thing shows while its write is under way. */
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  /** The same keys, read synchronously so a second click can't start a second write before React re-renders. */
  const inFlight = useRef(new Set<string>());
  const fileRows = caps.enabled ? files.data?.files : undefined;
  const items = useMemo(() => mergeFavorites(documents.data?.documents ?? [], fileRows ?? []), [documents.data, fileRows]);
  const stored = useMemo(() => new Set(items.map((item) => starKey(item.kind, item.id))), [items]);
  const documentsKnown = documents.data !== undefined;
  const filesKnown = fileRows !== undefined;
  const known = useCallback((kind: HomeKind) => (kind === 'document' ? documentsKnown : filesKnown), [documentsKnown, filesKnown]);
  const isStarred = useCallback((kind: HomeKind, id: string): boolean | null => {
    const key = starKey(kind, id);
    const shown = pending.get(key);
    if (shown !== undefined) return shown;
    return known(kind) ? stored.has(key) : null;
  }, [pending, stored, known]);
  const isBusy = useCallback((kind: HomeKind, id: string) => pending.has(starKey(kind, id)), [pending]);
  const { mutate: rereadDocuments } = documents;
  const { mutate: rereadFiles } = files;

  const toggle = useCallback(async (kind: HomeKind, id: string): Promise<WriteOutcome> => {
    const key = starKey(kind, id);
    if (inFlight.current.has(key)) return ALREADY;
    if (!known(kind)) return WAIT;
    inFlight.current.add(key);
    const next = !stored.has(key);
    setPending((current) => new Map(current).set(key, next));
    try {
      const outcome = await driveWrite(() => (next ? api.post(favoritePath(kind, id)) : api.delete(favoritePath(kind, id))),
        next ? 'Could not add it to Favourites' : 'Could not remove it from Favourites');
      await Promise.allSettled([kind === 'document' ? rereadDocuments() : rereadFiles()]);
      return outcome;
    } finally {
      inFlight.current.delete(key);
      setPending((current) => {
        const left = new Map(current);
        left.delete(key);
        return left;
      });
    }
  }, [stored, known, rereadDocuments, rereadFiles]);

  return {
    items,
    ready: documents.data !== undefined && (!caps.enabled || files.data !== undefined || files.error !== undefined),
    failed: documents.data === undefined && documents.error !== undefined,
    full: (documents.data?.documents?.length ?? 0) >= HOME_LIST_LIMIT || (fileRows?.length ?? 0) >= HOME_LIST_LIMIT,
    filesFailed: caps.enabled && files.data === undefined && files.error !== undefined,
    retry: () => { void rereadDocuments(); if (caps.enabled) void rereadFiles(); },
    isStarred,
    isBusy,
    toggle,
  };
}

/**
 * The star toggle: pressed while the item is a favourite. Its name stays the same either way (aria-pressed says
 * which). Disabled while the state is unknown (`on` null). While a write is under way it stays focusable (a
 * disabled button would drop keyboard focus) but is aria-disabled and ignores clicks.
 */
export function StarButton({ on, name, onToggle, busy }: { on: boolean | null; name: string; onToggle: () => void; busy?: boolean }): JSX.Element {
  const pressed = on === true;
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={`Favourite ${name}`}
      title={on === null ? 'Loading your Favourites…' : pressed ? 'Remove from Favourites' : 'Add to Favourites'}
      disabled={on === null}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      data-star=""
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); if (!busy) onToggle(); }}
      className="deft-icon-button relative z-[1] shrink-0 disabled:opacity-60 aria-disabled:opacity-60"
      style={{ color: pressed ? 'var(--warning)' : 'var(--outline)' }}
    >
      <Star size={16} strokeWidth={1.5} fill={pressed ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  );
}
