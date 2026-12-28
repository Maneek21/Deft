'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

// The Settings pages' own colours, as in agent-employee-access-form.tsx.
const MUTED = { color: 'var(--muted)' } as const;

type Project = { id: string; name: string; prefix: string };

const projects = (count: number) => (count === 1 ? '1 project' : `${count} projects`);
const same = (one: ReadonlySet<string>, other: ReadonlySet<string>) => one.size === other.size && [...one].every((id) => other.has(id));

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
  const [asked, setAsked] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  // The agent was read again and somebody else had changed its projects: they are shown, unless there are ticks not saved.
  const kept = useMemo(() => new Set(projectIds ?? []), [projectIds]);
  const [seen, setSeen] = useState<ReadonlySet<string>>(kept);
  if (!same(seen, kept)) {
    setSeen(kept);
    // Ticks behind "Every project" are no choice.
    const untouched = only === (seen.size > 0) && (!only || same(ticked, seen));
    if (untouched) setOnly(kept.size > 0);
    if (untouched || same(ticked, seen)) setTicked(kept);
    // A project made after this page was opened is not in the list yet. Until it is read again, it would look archived.
    if (offered && [...kept].some((id) => !seen.has(id) && !offered.some((project) => project.id === id))) {
      setOffered(null);
      setAsked((times) => times + 1);
    }
  }

  const load = useCallback(async () => {
    setLoadFailed(false);
    const answer = await read<Project[]>(api.get('/api/projects'));
    // A list that is out of date is not shown again.
    setOffered(answer.ok ? answer.data : null);
    setLoadFailed(!answer.ok);
    return answer.ok ? answer.data : null;
  }, []);
  useEffect(() => { if (canEdit) void load(); }, [canEdit, load, asked]);
  /** The list again. The tick of a project that is gone and was not on its list goes with it. */
  const loadAgain = async () => {
    const now = await load();
    if (now) setTicked((ids) => new Set([...ids].filter((id) => kept.has(id) || now.some((project) => project.id === id))));
    return now;
  };

  // Those on its list come first. A box moves only with a save.
  const listed = offered && [...offered.filter(({ id }) => kept.has(id)), ...offered.filter(({ id }) => !kept.has(id))];
  const long = (offered?.length ?? 0) > 10;
  const wanted = long ? search.trim().toLowerCase() : '';
  const shown = listed?.filter(({ name, prefix }) => `${name} ${prefix}`.toLowerCase().includes(wanted)) ?? [];
  const chosen = offered?.filter(({ id }) => ticked.has(id)).map(({ id }) => id) ?? [];
  const notShown = offered ? ticked.size - chosen.length : 0;
  const next = only ? chosen : [];
  const canSave = !saving && !(only && chosen.length === 0) && !same(new Set(next), kept);

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setResult(null);
    const answer = await send(api.put(`/api/agent-employees/${agentId}`, { project_ids: next }));
    if (!answer.ok && answer.code === 'VALIDATION_ERROR') {
      // A project was archived or deleted while the page was open.
      const now = await loadAgain();
      setResult({ ok: false, text: `Not saved: one of the ticked projects was archived or deleted after you opened this page.${now ? ' The list is up to date again.' : ''}` });
      setSaving(false);
      return;
    }
    setSaving(false);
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
        <p>{kept.size > 0 ? 'This agent works only in the projects chosen for it.' : 'This agent works in every project.'}</p>
      ) : (
        <>
          <fieldset className="space-y-3" disabled={saving}>
            <legend className="sr-only">Projects this agent works in</legend>
            {choice(false, 'Every project', 'It can work with the tasks of every project, new ones too. Agents start like this.')}
            {choice(true, 'Only some projects', 'It can’t see, add or change tasks anywhere else. If all of them are archived or deleted, it can’t work on tasks until you choose others.')}
          </fieldset>
          {only && (
            <div className="mt-3 min-w-0 rounded-xl p-3" style={{ border: '1px solid var(--border)' }}>
              {loadFailed ? (
                <div role="alert" className="flex flex-wrap items-center gap-3 text-xs">
                  <p>The projects could not be loaded.</p>
                  <button type="button" onClick={() => void loadAgain()} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
                </div>
              ) : !offered ? (
                <p role="status" className="text-xs" style={MUTED}>Loading…</p>
              ) : offered.length === 0 ? (
                <p className="text-xs" style={MUTED}>{notShown > 0 ? 'There are no active projects.' : 'There are no projects yet.'}</p>
              ) : (
                <fieldset disabled={saving}>
                  <legend className="sr-only">Its projects</legend>
                  {long && (
                    <input type="search" aria-label="Find a project" placeholder="Find a project" value={search} onChange={(event) => setSearch(event.target.value)}
                      className="deft-input mb-2" />
                  )}
                  <ul className="max-h-64 space-y-1 overflow-y-auto p-1">
                    {shown.map(({ id, name, prefix }) => (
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
                  {shown.length === 0 && <p className="text-xs" style={MUTED}>No matching projects.</p>}
                  {long && <p role="status" className="mt-2 text-xs" style={MUTED}>{chosen.length} of {offered.length} ticked</p>}
                </fieldset>
              )}
              {offered && offered.length > 0 && chosen.length === 0 && <p className="mt-2 text-xs" style={MUTED}>Tick at least one project.</p>}
              {notShown > 0 && (
                <p className="mt-2 text-xs" style={MUTED}>
                  {projects(notShown)} on its list {notShown === 1 ? 'was' : 'were'} archived or deleted.{chosen.length > 0 ? ` Saving takes ${notShown === 1 ? 'it' : 'them'} off.` : kept.size === notShown && ' Until you choose others, this agent can’t add tasks anywhere.'}
                </p>
              )}
            </div>
          )}
          <p className="mt-3 text-xs" style={MUTED}>This is about tasks. Channels, documents, Knowledge and apps have their own access.</p>
          {result && <p role={result.ok ? 'status' : 'alert'} ref={bringIntoView} className="mt-3 text-xs">{result.text}</p>}
          <button type="button" onClick={() => void save()} disabled={!canSave} className="deft-btn deft-btn-primary mt-4">
            {saving ? 'Saving…' : 'Save projects'}
          </button>
        </>
      )}
    </section>
  );
}
