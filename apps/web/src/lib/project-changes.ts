// The Tasks page and the side menu each hold the list of projects. A change made in one of them is told to both, in this tab.
export type ProjectChange = { id: string; action: 'updated' | 'archived' | 'deleted' };

const listeners = new Set<(change: ProjectChange) => void>();

export function announceProjectChange(change: ProjectChange): void {
  for (const listener of [...listeners]) listener(change);
}

/** Any of them may have changed, or could not be read, while the connection was lost: whoever shows the list reads it again. */
export function announceProjectsAgain(): void {
  announceProjectChange({ id: '', action: 'updated' });
}

/** Subscribes; returns the unsubscribe. */
export function onProjectChange(listener: (change: ProjectChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Who may archive, delete or restore a project and choose its lead: owners, admins and its lead, never a guest (the API's rule). */
export function managesProject(person: { id: string; role?: string | null } | null | undefined, leadId: string | null | undefined): boolean {
  return person?.role === 'owner' || person?.role === 'admin' || (person?.role === 'member' && Boolean(leadId) && leadId === person.id);
}

/** For how long a deleted project can be restored. */
export const PROJECT_RESTORE_DAYS = 7;
