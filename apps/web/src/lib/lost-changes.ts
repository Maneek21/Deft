import { api, hasStoredSessionChanged } from './api';

/**
 * Changes to a document that could not be saved any more (lib/collab-session.ts), said on whatever screen is open, the
 * document's own or another: the app layout hears of them. On its own, so that the layout loads nothing of live editing.
 */
export type LostChanges = {
  /** The document's title; null when it is not known. */
  title: string | null;
  /** The document's text with the changes in it, or the changed cells of a sheet, to copy; empty when there is none to give. */
  text: string;
};

type Listener = { tell: (lost: LostChanges, document: string) => void; takeBack?: (document: string) => void };
const listeners = new Set<Listener>();

/**
 * Calls `tell` for each document whose last changes were lost, and `takeBack` once a document may not be read any more:
 * its text goes from the screen. Returns the unsubscribe.
 */
export function onChangesLost(tell: Listener['tell'], takeBack?: Listener['takeBack']): () => void {
  const listener = { tell, takeBack };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** `document` names it for `takeBackLostChanges`, as lib/collab-session.ts keys it: its workspace, a new line, its id. */
export function sayChangesLost(lost: LostChanges, document: string): void {
  for (const { tell } of listeners) tell(lost, document);
}

export function takeBackLostChanges(document: string): void {
  for (const { takeBack } of listeners) takeBack?.(document);
}

/** How long the server is waited for before the text is copied without its answer. */
const ASK_MS = 3_000;

/** Asks the server, once, whether the document may still be read. Without an answer it may: these are the person's own words. */
export async function mayStillRead(document: string): Promise<boolean> {
  const session = api.getAccessToken();
  const id = document.slice(document.indexOf('\n') + 1);
  const status = await api.fetch(`/api/documents/${encodeURIComponent(id)}`, { method: 'GET', once: true, signal: AbortSignal.timeout(ASK_MS) })
    .then((response) => response.status, () => 0);
  return status !== 401 && status !== 403 && status !== 404 && !hasStoredSessionChanged(session);
}

export const changesLostMessage = ({ title }: LostChanges) =>
  `The last changes to ${title?.trim() ? `“${title.trim()}”` : 'a document'} were not saved, and can’t be saved any more.`;
