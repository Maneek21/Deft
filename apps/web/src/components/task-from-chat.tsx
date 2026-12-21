'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { lastProject, rememberProject } from '@/lib/last-project';
import { TaskQuickCreate, type TaskQuickCreateProject } from './task-quick-create';
import { useToast } from './toast';

type Project = TaskQuickCreateProject & { linked_to_space?: boolean; can_add_tasks?: boolean };

/** The New task form over a chat. It starts on the chat's own project, else on the one this person used last. */
export function TaskFromChat({ spaceId, title, description, messageId, onClose }: {
  spaceId: string;
  title: string;
  description: string;
  /** Empty for a task that no message asked for. */
  messageId: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const { user, org } = useAuth();
  const [projects, setProjects] = useState<Project[] | null>(null);

  useEffect(() => {
    let gone = false;
    void (async () => {
      const res = await api.get(`/api/projects?space_id=${encodeURIComponent(spaceId)}`).catch(() => null);
      const found: Project[] | null = res?.ok ? await res.json().catch(() => null) : null;
      if (gone) return;
      const available = found?.filter(project => project.can_add_tasks !== false);
      if (available?.length) return setProjects(available);
      toast(found ? { message: 'You have no project to put a task in yet.' } : { message: 'Your projects did not load. Try again.', tone: 'error' });
      onClose();
    })();
    return () => { gone = true; };
    // Read once for each time the form opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId]);

  if (!projects) return (
    <div className="fixed inset-x-0 top-4 z-50 mx-auto flex w-fit items-center gap-3 rounded-lg bg-[var(--surface-container)] px-4 py-2 text-sm shadow-md">
      <span role="status">Loading projects…</span>
      <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={onClose}>Cancel</button>
    </div>
  );
  const who = user && org ? { orgId: org.id, userId: user.id } : null;
  const linked = projects.filter((project) => project.linked_to_space);
  const likely = linked.length ? linked : projects;
  const first = likely.length === 1 ? likely[0]! : likely.find((project) => project.id === lastProject(who));
  return (
    <TaskQuickCreate
      projectId={first?.id ?? null}
      projects={projects}
      initialTitle={title}
      initialDescription={description}
      sourceMessageId={messageId || undefined}
      onClose={onClose}
      onCreated={(result) => {
        onClose();
        const project = projects.find((one) => one.id === result?.projectId);
        if (project) rememberProject(who, project.id);
        const key = `${result?.task?.project_prefix ?? project?.prefix}-${result?.task?.number}`;
        toast({
          message: result?.agentDispatchNotice?.message || (project && result?.task ? `${key} is in ${project.name}` : 'Task created'),
          ...(project && result?.task ? { action: { label: 'Open task', run: async () => router.push(`/tasks?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(key)}`) } } : {}),
        });
      }}
    />
  );
}
