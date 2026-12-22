'use client';

import { useState, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { X, Archive, Trash2 } from 'lucide-react';
import ConfirmDialog from './confirm-dialog';
import { PRESET_COLORS, ProjectColorField } from './create-project-modal';
import { AppDialog } from './overlay-primitives';

type Project = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  description: string | null;
  lead_id: string | null;
  is_archived?: boolean;
  task_counter?: number;
  total_tasks?: number;
  done_tasks?: number;
};

type Member = {
  id: string;
  name: string;
  avatar_url?: string | null;
};

type Props = {
  project: Project;
  onClose: () => void;
  // Called after any successful mutation so the sidebar can refresh.
  // `action` communicates what happened so the parent can update local
  // state without a round-trip (e.g. remove from active list on archive).
  onUpdated?: (project: Project, action: 'updated' | 'archived' | 'deleted') => void;
};

export function ProjectSettingsModal({ project, onClose, onUpdated }: Props) {
  const { user } = useAuth();
  // Archive and delete are for owners, admins and the project's lead, never a
  // guest (the API refuses anyone else).
  const canManageLifecycle = user?.role === 'owner' || user?.role === 'admin'
    || (user?.role === 'member' && !!project.lead_id && project.lead_id === user.id);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [color, setColor] = useState(project.color ?? PRESET_COLORS[0]!.value);
  const [leadId, setLeadId] = useState<string | ''>(project.lead_id ?? '');
  const [members, setMembers] = useState<Member[]>([]);

  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);

  const selectedOnce = useRef(false);

  // Load org members for the lead picker. Silent-fail — if it fails the
  // lead dropdown simply shows only the currently-selected lead (if any).
  useEffect(() => {
    let cancelled = false;
    api.get('/api/members').then(async (res) => {
      if (!res.ok || cancelled) return;
      const data = (await res.json()) as Member[];
      if (!cancelled) setMembers(data);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const hasChanges =
    name.trim() !== project.name ||
    (description.trim() || null) !== (project.description ?? null) ||
    color !== (project.color ?? PRESET_COLORS[0]!.value) ||
    (leadId || null) !== (project.lead_id ?? null);

  const handleSave = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      // The lead is sent only when it was changed here: changing it needs an
      // owner, an admin or the current lead, and a stale value must not put
      // back a lead someone else has since changed.
      const leadChanged = (leadId || null) !== (project.lead_id ?? null);
      const res = await api.patch(`/api/projects/${project.id}`, {
        name: name.trim(),
        description: description.trim() || null,
        color,
        ...(leadChanged ? { lead_id: leadId || null } : {}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Failed to save' }));
        throw new Error(data.error || 'Failed to save');
      }
      const updated = (await res.json()) as Project;
      onUpdated?.(updated, 'updated');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    setArchiving(true);
    setError(null);
    try {
      const res = await api.patch(`/api/projects/${project.id}`, {
        is_archived: true,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Failed to archive' }));
        throw new Error(data.error || 'Failed to archive');
      }
      const updated = (await res.json()) as Project;
      onUpdated?.(updated, 'archived');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to archive');
    } finally {
      setArchiving(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await api.delete(`/api/projects/${project.id}`);
      if (!res.ok && res.status !== 204) {
        const data = await res.json().catch(() => ({ error: 'Failed to delete' }));
        throw new Error(data.error || 'Failed to delete');
      }
      onUpdated?.(project, 'deleted');
      setConfirmDelete(false);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const busy = saving || archiving || deleting;

  // A guest changes nothing about a project (the API refuses them).
  if (user?.role === 'guest') return null;

  return (
    <>
      <AppDialog
        onClose={() => { if (!busy) onClose(); }}
        title="Project settings"
        width={480}
        initialFocusRef={nameRef}
        headerActions={<button type="button" onClick={onClose} disabled={busy} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
            <button type="button" onClick={handleSave} disabled={busy || !name.trim() || !hasChanges} aria-busy={saving} className="deft-btn deft-btn-primary">
              {saving ? 'Saving...' : 'Save changes'}
            </button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <label className="block">
            <span className="deft-label mb-1 block">Name</span>
            <input
              ref={nameRef}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              // Opens with the whole name selected, ready to be replaced.
              onFocus={(e) => { if (selectedOnce.current) return; selectedOnce.current = true; e.currentTarget.select(); }}
              className="deft-input"
            />
          </label>

          <label className="block">
            <span className="deft-label mb-1 block">Prefix (immutable — task IDs reference it)</span>
            <input type="text" value={project.prefix} readOnly disabled className="deft-input font-mono" />
          </label>

          <label className="block">
            <span className="deft-label mb-1 block">Description (optional)</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="deft-input resize-none" />
          </label>

          <ProjectColorField value={color} onChange={setColor} />

          <label className="block">
            <span className="deft-label mb-1 block">Project lead (optional)</span>
            <select value={leadId} onChange={(e) => setLeadId(e.target.value)} className="deft-input">
              <option value="">No lead</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
              {leadId && !members.some((m) => m.id === leadId) && (
                <option value={leadId}>(current lead)</option>
              )}
            </select>
          </label>

          {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}

          {/* Archive and delete */}
          {canManageLifecycle && (
            <div className="flex flex-col gap-1 border-t border-[var(--ghost-border)] pt-4">
              <p className="deft-label mb-1">Danger zone</p>
              <button type="button" onClick={handleArchive} disabled={busy || project.is_archived} aria-busy={archiving} className="deft-list-row flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-[13px] disabled:opacity-50">
                <span className="flex items-center gap-2">
                  <Archive size={16} aria-hidden="true" />
                  {project.is_archived ? 'Already archived' : 'Archive project'}
                </span>
                <span className="text-[12px] text-[var(--outline)]">{archiving ? 'Archiving...' : 'Hide from sidebar'}</span>
              </button>
              <button type="button" onClick={() => setConfirmDelete(true)} disabled={busy} className="deft-list-row flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-[13px] text-[var(--danger)] disabled:opacity-50">
                <span className="flex items-center gap-2">
                  <Trash2 size={16} aria-hidden="true" />
                  Delete project
                </span>
                <span className="text-[12px] text-[var(--outline)]">7-day recovery window</span>
              </button>
            </div>
          )}
        </div>
      </AppDialog>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete project?"
          message={`"${project.name}" will be soft-deleted. Tasks remain in the database for audit but stop appearing in views. You can restore the project within 7 days from Settings → Recently deleted.`}
          confirmLabel={deleting ? 'Deleting...' : 'Delete'}
          cancelLabel="Cancel"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
