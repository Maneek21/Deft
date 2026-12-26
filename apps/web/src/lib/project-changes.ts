// The Tasks page and the side menu each hold the list of projects. A change made in one of them is told to both, in this
// tab and in the other open ones.
export type ProjectChange = { id: string; action: 'updated' | 'archived' | 'deleted' };

const listeners = new Set<(change: ProjectChange) => void>();

const tell = (change: ProjectChange) => { for (const listener of [...listeners]) listener(change); };

/** To the other tabs, where the browser has a way to them; undefined until it is asked for. */
let otherTabs: BroadcastChannel | null | undefined;
function openOtherTabs(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  if (otherTabs !== undefined) return otherTabs;
  try {
    otherTabs = new BroadcastChannel('deft:project-changes');
    otherTabs.onmessage = ({ data }: MessageEvent<Partial<ProjectChange> | null>) => {
      if (typeof data?.id === 'string' && (data.action === 'updated' || data.action === 'archived' || data.action === 'deleted')) tell({ id: data.id, action: data.action });
    };
  } catch { otherTabs = null; }
  return otherTabs;
}

export function announceProjectChange(change: ProjectChange): void {
  tell(change);
  openOtherTabs()?.postMessage({ id: change.id, action: change.action });
}

/**
 * Any of them may have changed, or could not be read, while the connection was lost: whoever shows the list here
 * reads it again. The other tabs lost it too, and each reads again for itself.
 */
export function announceProjectsAgain(): void {
  tell({ id: '', action: 'updated' });
}

/** Subscribes; returns the unsubscribe. */
export function onProjectChange(listener: (change: ProjectChange) => void): () => void {
  openOtherTabs();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Who may archive, delete or restore a project and choose its lead: owners, admins and its lead, never a guest (the API's rule). */
export function managesProject(person: { id: string; role?: string | null } | null | undefined, leadId: string | null | undefined): boolean {
  return person?.role === 'owner' || person?.role === 'admin' || (person?.role === 'member' && Boolean(leadId) && leadId === person.id);
}

/** For how long a deleted project can be restored. */
export const PROJECT_RESTORE_DAYS = 7;
