// The lines pasted on the Tasks page, one box for each project. They are held here and not by the page, so that leaving it
// neither stops the lines that are being made nor drops the ones that were not. In memory only, and gone with the session.
import { useSyncExternalStore } from 'react';
import { api, isSameWebSession, parseRetryAfterMs, readStoredAccessToken } from '@/lib/api';
import { createPastedTaskKeys, keepPastedTaskKeys, pastedLines, sendPastedTasks, type PasteAnswer, type PastedTaskKeys } from './pasted-tasks';
import { onSessionEnd } from './session-local-data';

export type PasteBox = {
  text: string;
  /** While its lines are being made: how many have had their answer, and the seconds left when the server asked to wait. */
  running: { done: number; total: number; waiting: number | null } | null;
  problem: string | null;
};
const EMPTY: PasteBox = { text: '', running: null, problem: null };

const boxes = new Map<string, PasteBox & { keys: PastedTaskKeys }>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

onSessionEnd(() => { boxes.clear(); changed(); });

/** Whose box it is: a project's, in one session. */
export const pasteBoxKey = (scope: string | null | undefined, projectId: string) => `${scope ?? ''}:${projectId}`;

export function usePasteBox(key: string | null): PasteBox {
  return useSyncExternalStore(subscribe, () => (key !== null && boxes.get(key)) || EMPTY, () => EMPTY);
}

function update(key: string, next: Partial<PasteBox>): void {
  boxes.set(key, { ...(boxes.get(key) ?? { ...EMPTY, keys: createPastedTaskKeys() }), ...next });
  changed();
}

/** What the person typed or pasted. A line that is taken out loses its request key; an empty box has nothing left. */
export function setPasteText(key: string, text: string): void {
  const box = boxes.get(key);
  if (box?.running) return;
  if (box) keepPastedTaskKeys(box.keys, pastedLines(text));
  if (text) { update(key, { text, problem: null }); return; }
  boxes.delete(key);
  changed();
}

/** The Tasks page on screen: whose project it shows, and whether its paste window is open. */
export type PasteScreen = { key: string | null; open: boolean; close: () => void; reload: () => unknown };
let screen: PasteScreen | null = null;
export function showPasteScreen(next: PasteScreen): () => void {
  screen = next;
  return () => { if (screen === next) screen = null; };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** "a minute", "5 minutes", "2 hours". */
function roughly(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const [count, unit] = minutes < 90 ? [minutes, 'minute'] : [Math.ceil(minutes / 60), 'hour'];
  return count === 1 ? `a ${unit}` : `${count} ${unit}s`;
}

/** Makes the tasks of a box, to the end wherever the person goes meanwhile, and says how it ended. */
export async function createPastedTasks(key: string, project: { id: string; name: string }, toast: (toast: { message: string; tone?: 'error' }) => void): Promise<void> {
  const box = boxes.get(key);
  const titles = pastedLines(box?.text ?? '');
  if (!box || box.running || titles.length === 0) return;
  const total = titles.length;
  const session = readStoredAccessToken();
  // The lines are this person's: once they have signed out, or someone else has signed in, nothing is sent or shown.
  const here = () => isSameWebSession(session, readStoredAccessToken());
  let done = 0;
  const progress = (waiting: number | null) => { if (here()) update(key, { running: { done, total, waiting }, problem: null }); };

  const send = async (title: string, requestKey: string): Promise<PasteAnswer> => {
    if (!here()) return { made: false, stop: true };
    const response = await api.post(`/api/projects/${project.id}/tasks`, { title }, { headers: { 'Idempotency-Key': requestKey } });
    if (response.ok) return { made: true };
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    const message = typeof body?.error === 'string' && body.error ? body.error : null;
    if (response.status === 429) return { made: false, retryInMs: parseRetryAfterMs(response.headers.get('Retry-After')), message };
    if (response.status === 404 && here()) {
      // Either the project is gone, or the task this line made before has been deleted since. Only the first ends it.
      const place = await api.get(`/api/projects/${project.id}`);
      return place.ok ? { made: false, forget: true, message } : { made: false, stop: true, blocked: [401, 403, 404].includes(place.status), message };
    }
    // The server knows this key from another request: only this line needs a new one.
    if (response.status === 409 && body?.code === 'IDEMPOTENCY_CONFLICT') return { made: false, forget: true, message };
    // Signed out, not allowed, deleted or paused: the next line would hear the same.
    const refused = [401, 403, 404, 409].includes(response.status) || body?.code === 'PAUSED';
    return { made: false, stop: refused, blocked: refused, message };
  };
  const wait = async (ms: number) => {
    // A little longer than asked, so the next request is not a moment too early.
    const until = Date.now() + ms + 500;
    for (let rest = ms; rest > 0 && here(); rest = until - Date.now()) {
      progress(Math.ceil(rest / 1000));
      await sleep(Math.min(rest, 1000));
    }
    progress(null);
  };

  // Closing or loading the tab again would end the work: the browser asks first.
  const warn = (event: BeforeUnloadEvent) => {
    if (here() && boxes.get(key)?.running) { event.preventDefault(); event.returnValue = ''; }
  };
  window.addEventListener('beforeunload', warn);
  progress(null);
  const { made, left, message, blocked, retryInMs } = await sendPastedTasks({ titles, keys: box.keys, send, wait, onProgress: (count) => { done = count; progress(null); } })
    .finally(() => window.removeEventListener('beforeunload', warn));
  if (!here()) return;

  const at = screen?.key === key ? screen : null;
  if (left.length === 0) {
    boxes.delete(key);
    changed();
    at?.close();
    toast({ message: `${made} task${made === 1 ? '' : 's'} created${at ? '' : ` in ${project.name}`}` });
  } else {
    const count = `${made} of ${total} task${total === 1 ? '' : 's'} created`;
    const next = retryInMs ? `Try again in about ${roughly(retryInMs)}.` : retryInMs === 0 ? 'Try again later.' : blocked ? null : 'Press Create to try again.';
    const say = (...parts: Array<string | null>) => parts.filter(Boolean).join(' ');
    update(key, { text: left.join('\n'), running: null, problem: say(`${count}.`, message, `The remaining line${left.length === 1 ? ' was' : 's were'} not created.`, next) });
    if (!at?.open) {
      toast({ message: say(`${count} in ${project.name}, ${left.length} ${left.length === 1 ? 'was' : 'were'} not.`, message, `The remaining line${left.length === 1 ? ' is' : 's are'} kept in the project’s Paste tasks window.`), tone: 'error' });
    }
  }
  at?.reload();
}
