'use client';

// A drive's settings: its name, and deleting it, for people with full access (PATCH and DELETE /api/drives/:id). What the
// API does not allow is said instead of offered: a personal drive keeps its name and stays, a drive of the workspace stays.
// A deleted drive has no way back, and the question says so.

import { useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useSWRConfig } from 'swr';
import { Trash2, X } from 'lucide-react';
import { api } from '@/lib/api';
import { DRIVES_KEY, driveKey, driveWrite, type WriteOutcome } from '@/lib/drive-actions';
import { FAVORITE_DOCUMENTS_KEY, FAVORITE_FILES_KEY, RECENT_DOCUMENTS_KEY, RECENT_FILES_KEY, SHARED_DOCUMENTS_KEY } from '@/lib/drive-home';
import type { DriveListItem } from '@/lib/drive-tree';
import ConfirmDialog from '../confirm-dialog';
import { AppDialog } from '../overlay-primitives';
import { useToast } from '../toast';

export type DriveSettingsTarget = Pick<DriveListItem, 'id' | 'name' | 'kind'> & { system_key?: string | null; is_mine?: boolean };

/** Drive home's lists of what is in the drives (lib/drive-home.ts). */
const HOME_KEYS = [FAVORITE_DOCUMENTS_KEY, RECENT_DOCUMENTS_KEY, SHARED_DOCUMENTS_KEY, FAVORITE_FILES_KEY, RECENT_FILES_KEY];
type HomeRows = { documents?: Array<{ drive_id: string }>; files?: Array<{ drive_id: string }> };

/**
 * `onRemoved`: the drive was deleted. Who opens it keeps it open until `onClose`, whatever the drive lists say by then: a
 * refusal has to stay readable.
 */
export function DriveSettingsDialog({ drive, onClose, onRemoved }: { drive: DriveSettingsTarget; onClose: () => void; onRemoved?: () => void }) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const { mutate } = useSWRConfig();
  const [name, setName] = useState(drive.name);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One press, one request: a second one comes before the window has drawn that it is busy.
  const running = useRef(false);
  /** The drive was refused: what the lists hold is out of date. */
  const refused = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const personal = drive.kind === 'personal';

  /** Reads the drive lists again, under the plain and the session's own keys, and what `also` names. */
  const refresh = (also?: string) => mutate((key) => typeof key === 'string' && (key.endsWith(DRIVES_KEY) || (also !== undefined && key.endsWith(also))));

  const close = () => {
    onClose();
    if (refused.current) void refresh(driveKey(drive.id));
  };

  const run = async (what: 'save' | 'delete', write: () => Promise<WriteOutcome>, after: () => void) => {
    if (running.current) return;
    running.current = true;
    setBusy(what);
    setError(null);
    const outcome = await write();
    running.current = false;
    setBusy(null);
    setAsking(false);
    if (!outcome.ok) {
      setError(outcome.status === 404 ? 'This drive is no longer there, or you can no longer open it.'
        : outcome.status === 403 ? 'Only people with full access can rename or delete this drive.' : outcome.message);
      if (outcome.status === 403 || outcome.status === 404) refused.current = true;
      return;
    }
    onClose();
    after();
  };
  const save = () => run('save', () => driveWrite(() => api.patch(driveKey(drive.id), { name: name.trim() }), 'The drive was not renamed. Try again.'), () => {
    toast({ message: 'Drive renamed' });
    void refresh(driveKey(drive.id));
  });
  const remove = () => run('delete', () => driveWrite(() => api.delete(driveKey(drive.id)), 'The drive was not deleted. Try again.'), () => {
    toast({ message: `“${drive.name}” is deleted` });
    if (pathname === `/drive/${drive.id}`) router.replace('/drive');
    void refresh();
    // What was in it leaves Drive home and Favourites at once; the lists are read again as well.
    const others = <T extends { drive_id: string }>(rows: T[]) => rows.filter((row) => row.drive_id !== drive.id);
    void mutate<HomeRows>((key) => typeof key === 'string' && HOME_KEYS.some((home) => key.endsWith(home)),
      (now) => now && { ...now, ...(now.documents && { documents: others(now.documents) }), ...(now.files && { files: others(now.files) }) });
    onRemoved?.();
  });
  const canSave = !busy && name.trim() !== '' && name.trim() !== drive.name.trim();

  return (
    <>
      <AppDialog
        onClose={() => { if (!running.current) close(); }}
        title="Drive settings"
        width={440}
        initialFocusRef={personal ? closeRef : nameRef}
        headerActions={<button ref={closeRef} type="button" onClick={close} disabled={busy !== null} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
        footer={!personal && (
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={close} disabled={busy !== null} className="deft-btn deft-btn-secondary">Cancel</button>
            <button type="button" onClick={() => void save()} disabled={!canSave} aria-busy={busy === 'save'} className="deft-btn deft-btn-primary">
              {busy === 'save' ? 'Saving...' : 'Save changes'}
            </button>
          </div>
        )}
      >
        {personal ? (
          <p className="text-[13px] leading-5 text-[var(--on-surface-variant)]">
            {drive.is_mine ? 'My drive holds your own documents. It keeps its name and can’t be deleted.' : 'This is someone’s own drive. It keeps its name and can’t be deleted.'}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <label className="block">
              <span className="deft-label mb-1 block">Name</span>
              <input
                ref={nameRef}
                type="text"
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSave) { e.preventDefault(); void save(); } }}
                className="deft-input"
              />
            </label>
            {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}
            <div className="border-t border-[var(--ghost-border)] pt-4">
              {drive.system_key ? (
                <p className="text-[13px] leading-5 text-[var(--on-surface-variant)]">This drive belongs to the whole workspace, so it can’t be deleted.</p>
              ) : (
                <button type="button" onClick={() => setAsking(true)} disabled={busy !== null} className="deft-list-row flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-[13px] text-[var(--danger)] disabled:opacity-50">
                  <span className="flex items-center gap-2"><Trash2 size={16} aria-hidden="true" />Delete drive</span>
                  <span className="text-[12px] text-[var(--outline)]">Can’t be taken back</span>
                </button>
              )}
            </div>
          </div>
        )}
      </AppDialog>
      {asking && (
        <ConfirmDialog
          title={`Delete “${drive.name}”?`}
          message="The drive and everything in it go away for everyone who can open it, and chats and projects linked to it lose the link. This cannot be taken back. Move what you want to keep to another drive first."
          confirmLabel={busy === 'delete' ? 'Deleting...' : 'Delete drive'}
          danger
          onConfirm={() => void remove()}
          onCancel={() => { if (!running.current) setAsking(false); }}
        />
      )}
    </>
  );
}
