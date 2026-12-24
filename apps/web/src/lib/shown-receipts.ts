/**
 * Tells the server which notifications popped up in a tab the person is at, so their browser alert, still waiting, is
 * not sent as well (api lib/web-push.ts shownInApp). Those that pop up within a second of each other go together.
 */
import { api, isSameWebSession } from './api';

/** Well inside the 10 seconds a browser alert waits (api lib/web-push.ts PUSH_WAIT_MS). */
export const SHOWN_COLLECT_MS = 1000;
/** The most ids one request takes (the server's limit). */
export const SHOWN_IDS_PER_REQUEST = 100;

const storedToken = (): string | null => {
  try {
    return localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token');
  } catch {
    return null;
  }
};

// keepalive: the request outlives the page when it is closing.
async function send(ids: string[]): Promise<void> {
  const res = await api.fetch('/api/notifications/shown', { method: 'POST', body: JSON.stringify({ ids }), keepalive: true });
  // A server from before this address takes them one by one.
  if (res.status !== 404) return;
  await Promise.all(ids.map((id) => api.fetch(`/api/notifications/${encodeURIComponent(id)}/shown`, { method: 'POST', keepalive: true })));
}

export class ShownReceipts {
  private ids: string[] = [];
  /** Whose pop-ups these are. */
  private token: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** This notification was just seen. */
  add(id: string): void {
    const token = storedToken();
    if (this.ids.length > 0 && !this.isFor(token)) this.ids = [];
    this.token = token;
    this.ids.push(id);
    if (this.ids.length >= SHOWN_IDS_PER_REQUEST) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), SHOWN_COLLECT_MS);
  }

  /** Sends what waits now. After another sign-in, or a sign-out, it is forgotten instead. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const ids = this.ids;
    this.ids = [];
    if (ids.length > 0 && this.isFor(storedToken())) void send(ids).catch(() => {});
  }

  private isFor(token: string | null): boolean {
    return token !== null && (token === this.token || isSameWebSession(token, this.token));
  }
}
