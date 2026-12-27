'use client';

// A project's Docs tab, mirroring a chat's (space-docs-tab.tsx): one centred
// column with the project's linked drives, each browsable, then the
// documents linked to the project. Everything comes from
// GET /api/projects/:id/documents, which lists only the drives this viewer
// holds a role on and the documents they can open. A project may have
// several linked drives, so one hidden from this viewer takes no place they
// could notice, and "Link a drive" is always offered. A link is a pointer:
// it gives nobody access to the drive or the document.

import { useMemo, useState } from 'react';
import useSWR from 'swr';
import { Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { MenuSelect } from '../controls/menu-select';
import { drivesKey, fetchScoped, type SessionScope } from './keys';
import { LinkedDocuments, useLinkedDocuments, type LinkedDrive as LinkedDriveRow } from './linked-docs';
import { SkeletonRows } from './skeleton-rows';
import { errorText, LinkedDrive, useEditorNames } from './space-docs-tab';

type ListedDrive = { id: string; name: string; role: string | null; frozen: boolean };

const heading = 'deft-label px-2 pb-1 pt-3';

/** The drives this viewer can open and hasn't seen linked yet: what "Link a drive" offers. */
export function linkableDrives(drives: readonly ListedDrive[], linked: readonly LinkedDriveRow[]): ListedDrive[] {
  const taken = new Set(linked.map((drive) => drive.id));
  return drives.filter((drive) => drive.role !== null && !drive.frozen && !taken.has(drive.id));
}

/** "Link a drive": a trigger row, then the inline card with "Drive" and "Link" / "Cancel". */
function LinkProjectDrive({ sessionScope, projectId, linked, onChanged }: {
  sessionScope: SessionScope; projectId: string; linked: readonly LinkedDriveRow[]; onChanged: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [driveId, setDriveId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drives = useSWR<{ drives: ListedDrive[] }>(open ? drivesKey(sessionScope) : null, fetchScoped);
  const offered = useMemo(() => linkableDrives(drives.data?.drives ?? [], linked), [drives.data, linked]);
  const chosen = offered.some((drive) => drive.id === driveId) ? driveId : offered[0]?.id ?? '';

  const link = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post(`/api/projects/${encodeURIComponent(projectId)}/drives`, { drive_id: chosen });
      if (!res.ok) {
        setError(await errorText(res, 'Could not link the drive'));
        return;
      }
      setOpen(false);
      await onChanged();
    } catch {
      setError('Could not link the drive');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}
        className="deft-control deft-control-sm mt-2 flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-[var(--bg-hover)]" style={{ color: 'var(--primary)' }}>
        <Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">Link a drive</span>
      </button>
    );
  }
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2 rounded-lg border p-3 max-[720px]:gap-3 pointer-coarse:gap-3" style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' }} data-testid="link-project-drive-form">
      <div className="text-[12px] font-medium" style={{ color: 'var(--on-surface)' }}>Link a drive to this project</div>
      <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        Linking doesn&apos;t share the drive: people see it here only if they can already open it.
      </p>
      {drives.error && <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load your drives.</p>}
      {!drives.error && !drives.data && <div role="status" aria-label="Loading your drives"><div aria-hidden="true" className="skeleton h-9 w-full" /></div>}
      {drives.data && offered.length === 0 && <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No other drive to link.</p>}
      {offered.length > 0 && (
        <MenuSelect ariaLabel="Drive" value={chosen} onChange={setDriveId} disabled={busy}
          options={offered.map((drive) => ({ value: drive.id, label: drive.name }))} />
      )}
      {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy || !chosen} onClick={() => { void link(); }} className="deft-btn deft-btn-primary">
          {busy ? 'Linking…' : 'Link'}
        </button>
        <button type="button" onClick={() => { setOpen(false); setError(null); }} className="deft-btn deft-btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ProjectDocsTab({ sessionScope, projectId, projectName, canLink }: { sessionScope: SessionScope; projectId: string; projectName: string; canLink: boolean }) {
  const state = useLinkedDocuments(sessionScope, 'project', projectId);
  const names = useEditorNames(sessionScope);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const first = state.first;
  const drives = first?.linked_drives ?? [];

  const unlink = async (drive: LinkedDriveRow) => {
    setUnlinking(drive.id);
    setDriveError(null);
    try {
      const res = await api.delete(`/api/projects/${encodeURIComponent(projectId)}/drives/${encodeURIComponent(drive.id)}`);
      // A link that is already gone is what was asked for.
      if (!res.ok && res.status !== 404) setDriveError(await errorText(res, 'Could not unlink the drive'));
    } catch {
      setDriveError('Could not unlink the drive');
    } finally {
      setUnlinking(null);
      await state.refresh();
    }
  };

  return (
    <div className="h-full min-h-0 overflow-y-auto px-2 py-2 md:px-4" data-testid="project-docs-tab">
      {state.error && !first ? (
        <div className="mx-auto flex w-full max-w-[760px] flex-wrap items-center gap-2 px-2 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Couldn&apos;t load this project&apos;s documents.
          <button type="button" onClick={() => { void state.refresh(); }} className="deft-btn deft-btn-ghost" style={{ color: 'var(--primary)' }}>Try again</button>
        </div>
      ) : null}
      {!state.error && !first && <SkeletonRows />}
      {first && (
        <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col">
          <div className={heading}>Linked drives</div>
          {drives.length === 0 && (
            <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No drive linked to {projectName} yet.</p>
          )}
          {drives.map((drive) => (
            <LinkedDrive key={drive.id} scope={sessionScope} drive={drive} action={canLink && (
              <button type="button" disabled={unlinking !== null} onClick={() => { void unlink(drive); }}
                aria-label={`Unlink ${drive.name}`} className="deft-btn deft-btn-ghost deft-btn-sm flex-shrink-0">
                {unlinking === drive.id ? 'Unlinking…' : 'Unlink'}
              </button>
            )} />
          ))}
          {driveError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>{driveError}</p>}
          {canLink && <LinkProjectDrive sessionScope={sessionScope} projectId={projectId} linked={drives} onChanged={state.refresh} />}
          <div className={heading}>Linked documents</div>
          <LinkedDocuments sessionScope={sessionScope} kind="project" id={projectId} state={state} names={names} canLink={canLink} />
        </div>
      )}
    </div>
  );
}
