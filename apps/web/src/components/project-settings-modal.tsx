'use client';

import { useState, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { announceProjectChange, managesProject, PROJECT_RESTORE_DAYS, type ProjectChange } from '@/lib/project-changes';
import { X, Archive, Trash2 } from 'lucide-react';
import ConfirmDialog from './confirm-dialog';
import { PRESET_COLORS, ProjectColorField } from './create-project-modal';
import { LoadFailed } from './load-failed';
import { AppDialog } from './overlay-primitives';
import { useToast } from './toast';

type Project = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  description: string | null;
  lead_id: string | null;
};

type Member = { id: string; name: string; kind?: string | null; role?: string; agent_can_invoke?: boolean };

type Seen = Pick<Project, 'name' | 'description' | 'color'>;

/** What the server said when it refused, or `fallback`. `now`: what it holds, when somebody else changed a field this window changes too. */
async function refusal(res: Response, fallback: string): Promise<{ text: string; now?: Partial<Seen> }> {
  if (res.status === 404) return { text: 'This project is no longer there. Close this window and reload the page.' };
  const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown; current?: Partial<Seen> } | null;
  if (body?.code === 'FIELD_CHANGED' && body.current) return { text: changedText(body.current), now: body.current };
  return { text: typeof body?.error === 'string' && body.error ? body.error : fallback };
}
function changedText(now: Partial<Seen>): string {
  return ['Someone else changed this project meanwhile. Your changes are not saved yet.',
    ...(now.name !== undefined ? [`The name is now: ${now.name}`] : []),
    ...(now.description !== undefined ? [now.description ? `The description is now: ${now.description}` : 'The description is empty now.'] : []),
    ...(now.color !== undefined ? [`The color is now: ${PRESET_COLORS.find((color) => color.value.toLowerCase() === now.color?.toLowerCase())?.name ?? (now.color || 'none')}`] : []),
    'Save again to put yours in its place.'].join('\n');
}
const NO_CONNECTION = 'Could not reach the server. Check your connection and try again.';

/**
 * A project's name, description, colour and lead, and archiving or deleting it. Every member may change the details; the
 * lead, archiving and deleting are for owners, admins and the lead. A guest has no settings. The API enforces the same.
 * `onRemoved`: it was archived or deleted.
 */
export function ProjectSettingsModal({ project, onClose, onRemoved }: { project: Project; onClose: () => void; onRemoved?: () => void }) {
  const { user } = useAuth();
  const toast = useToast();
  const manages = managesProject(user, project.lead_id);
  // What this window opened with. The project may change behind it, and that is not a change made here.
  const [seen, setSeen] = useState(project);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [color, setColor] = useState(project.color ?? PRESET_COLORS[0]!.value);
  const [leadId, setLeadId] = useState(project.lead_id ?? '');
  const [members, setMembers] = useState<Member[] | null>(null);
  const [membersFailed, setMembersFailed] = useState(false);
  const [membersAttempt, setMembersAttempt] = useState(0);
  const [busy, setBusy] = useState<'save' | 'archive' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<'archive' | 'delete' | null>(null);
  // One press, one request: a second one comes before the window has drawn that it is busy.
  const running = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const selectedOnce = useRef(false);

  // The people a lead is chosen from. Until they are here the choice stays as it is.
  useEffect(() => {
    let cancelled = false;
    setMembersFailed(false);
    api.get('/api/members').then(async (res) => {
      const people = res.ok ? await res.json() as Member[] : null;
      if (cancelled) return;
      if (Array.isArray(people)) setMembers(people);
      else setMembersFailed(true);
    }).catch(() => { if (!cancelled) setMembersFailed(true); });
    return () => { cancelled = true; };
  }, [membersAttempt]);

  // Only what was changed here is sent, with what stood there before, so an older window never puts back or writes over
  // what someone else has changed since.
  const texts = {
    ...(name.trim() !== seen.name.trim() ? { name: name.trim() } : {}),
    ...(description.trim() !== (seen.description ?? '').trim() ? { description: description.trim() || null } : {}),
    ...(color !== (seen.color ?? PRESET_COLORS[0]!.value) ? { color } : {}),
  };
  const expected = Object.fromEntries((Object.keys(texts) as Array<keyof Seen>).map((field) => [field, seen[field]]));
  const changes = {
    ...texts,
    ...(manages && (leadId || null) !== seen.lead_id ? { lead_id: leadId || null } : {}),
    ...(Object.keys(texts).length > 0 ? { expected } : {}),
  };
  const hasChanges = Object.keys(changes).length > 0;

  const run = async (what: 'save' | 'archive' | 'delete', request: () => Promise<Response>, action: ProjectChange['action'], done: string, failed: string) => {
    if (running.current) return;
    running.current = true;
    setBusy(what);
    setError(null);
    try {
      const res = await request();
      if (!res.ok) {
        const { text, now } = await refusal(res, failed);
        // No color counts here as another one than any that is chosen, also the one a project without a color shows.
        if (now) setSeen((before) => ({ ...before, ...now, ...(now.color === null && { color: '' }) }));
        setError(text);
        return;
      }
      announceProjectChange({ id: project.id, action });
      toast({ message: done });
      onClose();
      if (action !== 'updated') onRemoved?.();
    } catch {
      setError(NO_CONNECTION);
    } finally {
      running.current = false;
      setBusy(null);
      setAsking(null);
    }
  };
  const save = () => run('save', () => api.patch(`/api/projects/${project.id}`, changes), 'updated', 'Project saved', 'The project was not saved. Try again.');
  const archive = () => run('archive', () => api.patch(`/api/projects/${project.id}`, { is_archived: true }), 'archived', `“${project.name}” is archived`, 'The project was not archived. Try again.');
  const remove = () => run('delete', () => api.delete(`/api/projects/${project.id}`), 'deleted', `“${project.name}” is deleted`, 'The project was not deleted. Try again.');

  // A guest changes nothing about a project (the API refuses them).
  if (!user || user.role === 'guest') return null;

  // Someone's own agent that this person may not use cannot lead (the API refuses it).
  const choices = (members ?? []).filter((member) => member.agent_can_invoke !== false || member.id === project.lead_id);
  const peopleFailed = membersFailed && <LoadFailed what="the list of people" onRetry={() => setMembersAttempt((attempt) => attempt + 1)} className="mt-2" />;
  const chosenGuest = leadId !== (project.lead_id ?? '') ? choices.find((member) => member.id === leadId && member.role === 'guest') : undefined;
  const leadName = project.lead_id ? members?.find((member) => member.id === project.lead_id)?.name ?? 'Someone not in this list' : 'No lead';

  return (
    <>
      <AppDialog
        onClose={() => { if (!running.current) onClose(); }}
        title="Project settings"
        width={480}
        initialFocusRef={nameRef}
        headerActions={<button type="button" onClick={onClose} disabled={busy !== null} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy !== null} className="deft-btn deft-btn-secondary">Cancel</button>
            <button type="button" onClick={() => void save()} disabled={busy !== null || !name.trim() || !hasChanges} aria-busy={busy === 'save'} className="deft-btn deft-btn-primary">
              {busy === 'save' ? 'Saving...' : 'Save changes'}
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
            <span className="deft-label mb-1 block">Prefix (stays as it is: task IDs use it)</span>
            <input type="text" value={project.prefix} readOnly disabled className="deft-input font-mono" />
          </label>

          <label className="block">
            <span className="deft-label mb-1 block">Description (optional)</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="deft-input resize-none" />
          </label>

          <ProjectColorField value={color} onChange={setColor} />

          {manages ? (
            <div>
              <label className="block">
                <span className="deft-label mb-1 block">Project lead (optional)</span>
                <select value={leadId} onChange={(e) => setLeadId(e.target.value)} disabled={members === null} className="deft-input">
                  <option value="">No lead</option>
                  {choices.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
                  {leadId && !choices.some((member) => member.id === leadId) && <option value={leadId}>Current lead</option>}
                </select>
                <span className="mt-1 block text-[12px] leading-4 text-[var(--outline)] [overflow-wrap:anywhere]">
                  {chosenGuest ? `${chosenGuest.name} is a guest. As lead they will see every task in this project.`
                    : 'The lead sees every task in the project and, unless they are a guest, can archive or delete it.'}
                </span>
              </label>
              {peopleFailed}
            </div>
          ) : (
            <div>
              <p className="deft-label mb-1">Project lead</p>
              <p className="text-[13px] leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere]">{members !== null || !project.lead_id ? leadName : membersFailed ? 'Not known right now' : 'Loading...'}</p>
              <p className="mt-1 text-[12px] leading-4 text-[var(--outline)]">An owner, an admin or a lead who is not a guest can change the lead, and archive or delete the project.</p>
              {project.lead_id && peopleFailed}
            </div>
          )}

          {error && <p role="alert" className="whitespace-pre-wrap text-[13px] leading-5 text-[var(--danger)] [overflow-wrap:anywhere]">{error}</p>}

          {manages && (
            <div className="flex flex-col gap-1 border-t border-[var(--ghost-border)] pt-4">
              <button type="button" onClick={() => setAsking('archive')} disabled={busy !== null} className="deft-list-row flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-[13px] disabled:opacity-50">
                <span className="flex items-center gap-2"><Archive size={16} aria-hidden="true" />Archive project</span>
                <span className="text-[12px] text-[var(--outline)]">Restore any time</span>
              </button>
              <button type="button" onClick={() => setAsking('delete')} disabled={busy !== null} className="deft-list-row flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-[13px] text-[var(--danger)] disabled:opacity-50">
                <span className="flex items-center gap-2"><Trash2 size={16} aria-hidden="true" />Delete project</span>
                <span className="text-[12px] text-[var(--outline)]">Restore within {PROJECT_RESTORE_DAYS} days</span>
              </button>
            </div>
          )}
        </div>
      </AppDialog>

      {asking === 'archive' && (
        <ConfirmDialog
          title={`Archive “${project.name}”?`}
          message="Its tasks are kept as they are, but the project and its tasks leave the side menu, My Tasks and Home for everyone. You can restore it any time under Archived and deleted projects."
          confirmLabel={busy === 'archive' ? 'Archiving...' : 'Archive project'}
          onConfirm={() => void archive()}
          onCancel={() => { if (!running.current) setAsking(null); }}
        />
      )}
      {asking === 'delete' && (
        <ConfirmDialog
          title={`Delete “${project.name}”?`}
          message={`The project and all its tasks go away for everyone, and its tasks can no longer be changed. You can restore it with its tasks for ${PROJECT_RESTORE_DAYS} days, under Archived and deleted projects.`}
          confirmLabel={busy === 'delete' ? 'Deleting...' : 'Delete project'}
          danger
          onConfirm={() => void remove()}
          onCancel={() => { if (!running.current) setAsking(null); }}
        />
      )}
    </>
  );
}
