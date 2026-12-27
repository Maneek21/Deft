import type { NotifyLevel } from '../components/space-chat-header';
import { api } from './api';
import { serialWrites } from './serial-writes';
import { forThisSession, sessionHeld } from './session-writer';

type Space = { notification_level?: string; is_muted?: boolean };
type Saved = { level: NotifyLevel; muted: boolean };
type Change = { level: NotifyLevel } | { muted: boolean };

function fromList(space?: Space): Saved {
  const level = space?.notification_level;
  return { level: level === 'mentions' || level === 'nothing' ? level : 'all', muted: !!space?.is_muted };
}

// Start the clock when this choice reaches the front of the queue. Abort the
// request too, so a delayed session refresh cannot send it after the deadline.
async function saveChoice(id: string, level: NotifyLevel) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Saving notification level timed out'));
    }, 10_000);
  });
  try {
    return await Promise.race([
      api.patch(`/api/spaces/${id}/notification-level`, { level }, { signal: controller.signal }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Owned by the signed-in layout so leaving and reopening chat keeps both
// the queue and the choices it is saving.
export class NotificationLevels {
  private readonly enqueue = serialWrites();
  private readonly changes = new Map<string, { saved: Saved; choice?: NotifyLevel; pending: number }>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  shown(id: string, space?: Space): NotifyLevel {
    const change = this.changes.get(id);
    const saved = change?.saved ?? fromList(space);
    return change?.choice ?? (saved.muted ? 'nothing' : saved.level);
  }

  // Call the returned function only when publishing a successful spaces read.
  // A save finishing during that read makes its list too old to release the hold.
  beginRead() {
    const revision = this.revision;
    return () => {
      if (revision !== this.revision) return;
      for (const [id, change] of this.changes) {
        if (!change.pending) this.changes.delete(id);
      }
    };
  }

  save(id: string, space: Space | undefined, update: Change, refresh: () => unknown) {
    const change = this.changes.get(id) ?? { saved: fromList(space), pending: 0, choice: undefined };
    this.changes.set(id, change);
    change.pending++;
    if ('level' in update) change.choice = update.level;
    this.listeners.forEach(listener => listener());
    const held = sessionHeld();
    const send = forThisSession(() => ('level' in update ? saveChoice(id, update.level) : api.patch(`/api/spaces/${id}/mute`, update)), held);

    return this.enqueue(async () => {
      try {
        const response = await send();
        if (response.ok) {
          if ('level' in update) {
            change.saved = { level: update.level, muted: update.level === 'nothing' };
          } else {
            change.saved.muted = update.muted;
            if (!update.muted && change.saved.level === 'nothing') change.saved.level = 'all';
          }
        }
        return response;
      } finally {
        this.revision++;
        if (--change.pending === 0) change.choice = undefined;
        this.listeners.forEach(listener => listener());
      }
    }, () => { if (held()) void Promise.resolve(refresh()).catch(() => undefined); });
  }
}
