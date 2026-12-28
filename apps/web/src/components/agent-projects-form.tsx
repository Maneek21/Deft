'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

// The Settings pages' own colours, as in agent-employee-access-form.tsx.
const MUTED = { color: 'var(--muted)' } as const;

type Project = { id: string; name: string; prefix: string };

const projects = (count: number) => (count === 1 ? '1 project' : `${count} projects`);

/** "Projects": every project, or only the ones ticked. The server keeps an empty list as "every project", so that is never sent for "only". */
export function AgentProjectsForm({ agentId, projectIds, canEdit, onSaved }: {
  agentId: string;
  /** Null and empty both mean every project. */
  projectIds: string[] | null | undefined;
  canEdit: boolean;
  onSaved: (projectIds: string[]) => void;
}) {
  const [only, setOnly] = useState((projectIds?.length ?? 0) > 0);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set(projectIds ?? []));
  const [offered, setOffered] = useState<Project[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoadFailed(false);
    const answer = await read<Project[]>(api.get('/api/projects'));
    if (answer.ok) setOffered(answer.data); else setLoadFailed(true);
    return answer.ok ? answer.data : null;
  }, []);
  useEffect(() => { if (canEdit) void load(); }, [canEdit, load]);

  const chosen = offered?.filter(({ id }) => ticked.has(id)).map(({ id }) => id) ?? [];
  const notShown = offered ? ticked.size - chosen.length : 0;
  const next = only ? chosen : [];
  const kept = projectIds ?? [];
  const canSave = !saving && !(only && chosen.length === 0) && (next.length !== kept.length || next.some((id) => !kept.includes(id)));

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setResult(null);
    const answer = await send(api.put(`/api/agent-employees/${agentId}`, { project_ids: next }));
    setSaving(false);
    if (!answer.ok && answer.code === 'VALIDATION_ERROR') {
      // A project was archived or deleted while the page was open: the list is read again, and its tick goes with it.
      setResult({ ok: false, text: 'Not saved: a project you ticked was just archived or deleted. The list is up to date again.' });
      const now = await load();
      if (now) setTicked((ids) => new Set([...ids].filter((id) => kept.includes(id) || now.some((project) => project.id === id))));
      return;
    }
    setResult(answer.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: answer.reason });
    if (!answer.ok) return;
    setTicked(new Set(next));
    onSaved(next);
  };

  const choice = (value: boolean, title: string, hint: string) => (
    <label className="flex cursor-pointer items-start gap-2">
      <input type="radio" name="agent-projects" checked={only === value} onChange={() => { setOnly(value); setResult(null); }} className="mt-1" />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-xs" style={MUTED}>{hint}</span>
      </span>
    </label>
  );

  return (
    <section className="deft-soft-card min-w-0 p-5 text-sm" aria-label="Projects">
      <h2 className="mb-3 text-base font-semibold text-[var(--on-surface)]">Projects</h2>
      {!canEdit ? (
        <p>{projectIds?.length ? `This agent works in ${projects(projectIds.length)} only.` : 'This agent works in every project.'}</p>
      ) : (
        <>
          <fieldset className="space-y-3" disabled={saving}>
            <legend className="sr-only">Projects this agent works in</legend>
            {choice(false, 'Every project', 'It can work with the tasks of every project, new ones too. Agents start like this.')}
            {choice(true, 'Only some projects', 'It can’t see, add or change tasks anywhere else. If all of them are archived or deleted, it gets no others instead.')}
          </fieldset>
          {only && (
            <div className="mt-3 min-w-0 rounded-xl p-3" style={{ border: '1px solid var(--border)' }}>
              {loadFailed ? (
                <p role="alert" className="text-xs">
                  The projects could not be loaded. <button type="button" onClick={() => void load()} className="underline">Try again</button>
                </p>
              ) : !offered ? (
                <p className="text-xs" style={MUTED}>Loading…</p>
              ) : offered.length === 0 ? (
                <p className="text-xs" style={MUTED}>There are no projects yet.</p>
              ) : (
                <fieldset disabled={saving}>
                  <legend className="sr-only">Its projects</legend>
                  <ul className="max-h-64 space-y-1 overflow-y-auto">
                    {offered.map(({ id, name, prefix }) => (
                      <li key={id}>
                        <label className="deft-control deft-control-sm flex cursor-pointer items-center gap-2">
                          <input type="checkbox" checked={ticked.has(id)} onChange={() => {
                            setResult(null);
                            setTicked((now) => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; });
                          }} />
                          <span className="min-w-0 truncate" title={name}>{name}</span>
                          <span className="deft-num shrink-0 text-xs" style={MUTED}>{prefix}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </fieldset>
              )}
              {offered && offered.length > 0 && chosen.length === 0 && <p className="mt-2 text-xs" style={MUTED}>Tick at least one project.</p>}
              {notShown > 0 && (
                <p className="mt-2 text-xs" style={MUTED}>
                  {projects(notShown)} on its list {notShown === 1 ? 'was' : 'were'} archived or deleted.{chosen.length > 0 ? ` Saving takes ${notShown === 1 ? 'it' : 'them'} off.` : kept.length === notShown && ' Until you choose others, this agent can add tasks nowhere.'}
                </p>
              )}
            </div>
          )}
          <p className="mt-3 text-xs" style={MUTED}>This is about tasks. Channels, documents and Knowledge have their own access.</p>
          {result && <p role={result.ok ? 'status' : 'alert'} ref={bringIntoView} className="mt-3 text-xs">{result.text}</p>}
          <button type="button" onClick={() => void save()} disabled={!canSave} className="deft-btn deft-btn-primary mt-4">
            {saving ? 'Saving…' : 'Save projects'}
          </button>
        </>
      )}
    </section>
  );
}
