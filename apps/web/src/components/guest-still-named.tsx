'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { read } from '@/lib/settings-request';

type NamedAs = 'assigned' | 'created' | 'viewer';
type StillNamed = {
  tasks: Array<{ id: string; ref: string; title: string; named_as: NamedAs[] }>;
  task_count: number;
  projects: Array<{ id: string; name: string }>;
  project_count: number;
  hidden: boolean;
};

const WHY: Record<NamedAs, string> = { assigned: 'assigned', created: 'created', viewer: 'viewer' };

/** What a guest still sees after leaving `spaceId`, for the question that takes them out of it. */
export function useGuestStillNamed(spaceId: string | undefined, guestId: string | undefined) {
  const [answer, setAnswer] = useState<{ of: string; named: StillNamed | null } | null>(null);
  const key = spaceId && guestId ? `${spaceId}/${guestId}` : null;
  useEffect(() => {
    if (!key) return;
    let current = true;
    setAnswer(null);
    void read<StillNamed>(api.get(`/api/spaces/${spaceId}/members/${guestId}/still-named`)).then((got) => {
      if (current) setAnswer({ of: key, named: got.ok && Array.isArray(got.data?.tasks) ? got.data : null });
    });
    return () => { current = false; };
  }, [key, spaceId, guestId]);
  const here = answer?.of === key ? answer : null;
  return { loading: key !== null && !here, failed: !!here && !here.named, named: here?.named ?? null };
}

const more = (count: number, shown: number) => count > shown && (
  <li className="text-[var(--on-surface-variant)]">and {(count - shown).toLocaleString('en-US')} more</li>
);

export function GuestStillNamed({ name, state }: { name: string; state: ReturnType<typeof useGuestStillNamed> }) {
  const { loading, failed, named } = state;
  if (loading) return <p role="status" className="text-[13px] text-[var(--on-surface-variant)]">Looking for tasks that name {name}…</p>;
  if (failed) return <p role="alert" className="text-[13px] text-[var(--on-surface)] [overflow-wrap:anywhere]">Could not check which tasks still name {name}. They will still see those tasks.</p>;
  if (!named || (named.task_count === 0 && named.project_count === 0 && !named.hidden)) return null;
  return (
    <div className="space-y-3 text-[13px] leading-[18px] text-[var(--on-surface)] [overflow-wrap:anywhere]">
      {named.task_count > 0 && (
        <div>
          <p>{name} will still see {named.task_count === 1 ? 'this task, because they are named on it' : 'these tasks, because they are named on them'}:</p>
          <ul aria-label={`Tasks that name ${name}`} className="mt-2 max-h-[200px] space-y-1 overflow-y-auto">
            {named.tasks.map((task) => (
              <li key={task.id}>
                <a href={`/tasks?task=${encodeURIComponent(task.id)}`} target="_blank" rel="noopener" className="text-[var(--primary)] hover:underline">
                  {task.ref} {task.title}
                </a>
                <span className="text-[var(--on-surface-variant)]"> ({task.named_as.map((why) => WHY[why]).join(', ')})</span>
              </li>
            ))}
            {more(named.task_count, named.tasks.length)}
          </ul>
        </div>
      )}
      {named.project_count > 0 && (
        <div>
          <p>They lead {named.project_count === 1 ? 'this project, and still see its tasks' : 'these projects, and still see their tasks'}:</p>
          <ul aria-label={`Projects ${name} leads`} className="mt-2 max-h-[120px] space-y-1 overflow-y-auto">
            {named.projects.map((project) => (
              <li key={project.id}>
                <a href={`/tasks?project=${encodeURIComponent(project.id)}`} target="_blank" rel="noopener" className="text-[var(--primary)] hover:underline">{project.name}</a>
              </li>
            ))}
            {more(named.project_count, named.projects.length)}
          </ul>
        </div>
      )}
      {named.hidden && (
        <p className="text-[var(--on-surface-variant)]">
          {named.task_count + named.project_count > 0 ? "There may be other tasks you can't open." : `${name} may still see tasks you can't open.`}
        </p>
      )}
    </div>
  );
}
