'use client';

import { useState, useEffect, useCallback } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { managesProject, PROJECT_RESTORE_DAYS } from '@/lib/project-changes';
import { read } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { Archive, RotateCcw, Loader2, FolderX, Clock3, ShieldCheck } from 'lucide-react';
import { formatRelative } from '@/lib/time';

type StoredProject = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  lead_id?: string | null;
  is_archived?: boolean;
  deleted_at?: string;
};
type Kind = 'archived' | 'deleted';
type List = { projects: StoredProject[]; loading: boolean; failed: { refused: boolean } | null };

const PATHS: Record<Kind, string> = { archived: '/api/projects?include_archived=true', deleted: '/api/projects/recently-deleted' };
const EMPTY: Record<Kind, [string, string]> = {
  archived: ['No archived projects.', 'A project you archive appears here until someone restores it.'],
  deleted: ['Nothing is in recovery.', `Projects deleted in the last ${PROJECT_RESTORE_DAYS} days will appear here with a restore button.`],
};

/** "Deleted 2 days ago, 5 days left to restore". */
function deletedNote(at: string): string {
  const left = Math.max(1, Math.ceil(PROJECT_RESTORE_DAYS - (Date.now() - new Date(at).getTime()) / 86_400_000));
  return `Deleted ${formatRelative(at)}, ${left} day${left === 1 ? '' : 's'} left to restore`;
}

function useProjectList(kind: Kind, enabled: boolean) {
  const [list, setList] = useState<List>({ projects: [], loading: true, failed: null });
  const load = useCallback(async () => {
    if (!enabled) return;
    setList((now) => ({ ...now, loading: true }));
    const answer = await read<StoredProject[]>(api.get(PATHS[kind]));
    setList((now) => ({
      projects: answer.ok ? (kind === 'archived' ? answer.data.filter((project) => project.is_archived) : answer.data) : answer.refused ? [] : now.projects,
      loading: false,
      failed: answer.ok ? null : { refused: answer.refused },
    }));
  }, [kind, enabled]);
  useEffect(() => { void load(); }, [load]);
  const drop = useCallback((id: string) => setList((now) => ({ ...now, projects: now.projects.filter((project) => project.id !== id) })), []);
  return { ...list, load, drop };
}

export default function ProjectsRecoveryPage() {
  const { user } = useAuth();
  // A guest cannot restore a project (the API refuses them), and is not told which there were.
  const guest = user?.role === 'guest';
  const archived = useProjectList('archived', !guest);
  const deleted = useProjectList('deleted', !guest);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleRestore = async (kind: Kind, id: string) => {
    if (restoringId) return;
    setRestoringId(id);
    setError(null);
    try {
      const res = await (kind === 'archived' ? api.patch(`/api/projects/${id}`, { is_archived: false }) : api.post(`/api/projects/${id}/restore`, {}));
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setError(j?.error || `Restore failed (HTTP ${res.status})`);
        return;
      }
      // A project that was archived before it was deleted comes back archived, so both lists are read again.
      (kind === 'archived' ? archived : deleted).drop(id);
      void archived.load();
      void deleted.load();
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setRestoringId(null);
    }
  };

  const section = (kind: Kind, list: ReturnType<typeof useProjectList>, title: string) => (
    <section aria-labelledby={`${kind}-projects`} className="mb-8">
      <h2 id={`${kind}-projects`} className="deft-section-title mb-3 text-[var(--on-surface)]">{title}</h2>
      {!list.loading && list.failed && list.projects.length > 0 && (
        <LoadFailed what={`${kind} projects`} refused={list.failed.refused} onRetry={() => void list.load()} className="mb-2" />
      )}
      {list.loading && list.projects.length === 0 ? (
        <div className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--muted)' }}>
          <Loader2 size={14} className="animate-spin" /> Loading…
        </div>
      ) : list.failed && list.projects.length === 0 ? (
        <LoadFailed what={`${kind} projects`} refused={list.failed.refused} onRetry={() => void list.load()} />
      ) : list.projects.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[var(--outline-variant)] px-6 py-8 text-center">
          <FolderX size={24} strokeWidth={1.25} style={{ color: 'var(--muted)' }} aria-hidden="true" />
          <p className="text-[13px] mt-3 font-medium" style={{ color: 'var(--foreground)' }}>{EMPTY[kind][0]}</p>
          <p className="text-[12px] mt-1" style={{ color: 'var(--muted)' }}>{EMPTY[kind][1]}</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {list.projects.map((p) => (
            <li key={p.id} className="deft-soft-card flex items-center gap-3 px-3 py-3 ">
              <div aria-hidden="true" className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0" style={{ background: p.color ?? 'var(--surface-container)' }}>
                <Archive size={14} strokeWidth={1.5} style={{ color: 'var(--on-primary, white)' }} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span title={p.name} className="text-[13px] font-medium truncate" style={{ color: 'var(--foreground)' }}>{p.name}</span>
                  <span className="text-[11px] px-1.5 py-0.5 rounded-full" style={{ background: 'var(--surface-container)', color: 'var(--muted)', fontFamily: 'var(--font-mono)' }}>
                    {p.prefix}
                  </span>
                </div>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--muted)' }}>
                  {p.deleted_at ? deletedNote(p.deleted_at) : 'Archived'}
                  {!managesProject(user, p.lead_id) && '. An owner, an admin or a project lead who is not a guest can restore it.'}
                </p>
              </div>
              {managesProject(user, p.lead_id) && (
                <button
                  type="button"
                  onClick={() => handleRestore(kind, p.id)}
                  disabled={restoringId !== null}
                  aria-busy={restoringId === p.id}
                  aria-label={`Restore ${p.name}`}
                  className="deft-btn deft-btn-secondary"
                >
                  {restoringId !== p.id && <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />}
                  {restoringId === p.id ? 'Restoring…' : 'Restore'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
    <div className="max-w-4xl mx-auto px-6 py-8">
      <div className="mb-5">
        <span
          className="text-[11px] font-semibold"
          style={{ color: 'var(--muted)' }}
        >
          Projects
        </span>
        <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mt-2">
          Project recovery
        </h1>
        {!guest && (
          <p className="text-[13px] mt-1 max-w-[620px]" style={{ color: 'var(--muted)' }}>
            Restore an archived or deleted project with its tasks, comments and history. An archived project stays here until it is restored, a deleted one for {PROJECT_RESTORE_DAYS} days.
          </p>
        )}
      </div>

      {guest ? (
        <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Guests can’t restore projects. Ask a member of the workspace.</p>
      ) : (
        <>
          {error && (
            <div role="alert" className="text-[12px] px-3 py-2 rounded-md mb-4" style={{ background: 'var(--danger-subtle)', color: 'var(--danger)' }}>
              {error}
            </div>
          )}
          {section('archived', archived, 'Archived')}
          {section('deleted', deleted, 'Recently deleted')}
          <div className="grid gap-3 md:grid-cols-3">
            <RecoveryNote icon={Clock3} title="7-day window" body="Projects deleted in the last 7 days are listed here to restore." />
            <RecoveryNote icon={RotateCcw} title="Restore in place" body="Tasks, project metadata, and history come back together." />
            <RecoveryNote icon={ShieldCheck} title="Audit-safe" body="Deletion and restore events stay visible for review." />
          </div>
        </>
      )}
    </div>
    </div>
  );
}

function RecoveryNote({
  icon: Icon,
  title,
  body,
}: {
  icon: typeof Clock3;
  title: string;
  body: string;
}) {
  return (
    <div
      className="deft-soft-card p-4"
    >
      <Icon size={16} strokeWidth={1.75} style={{ color: 'var(--primary)' }} />
      <p className="text-[13px] font-semibold mt-3" style={{ color: 'var(--foreground)' }}>{title}</p>
      <p className="text-[12px] leading-relaxed mt-1" style={{ color: 'var(--muted)' }}>{body}</p>
    </div>
  );
}
