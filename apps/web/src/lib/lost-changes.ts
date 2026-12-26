/**
 * Changes to a document that could not be saved any more (lib/collab-session.ts), said on whatever screen is open, the
 * document's own or another: the app layout hears of them. On its own, so that the layout loads nothing of live editing.
 */
export type LostChanges = {
  /** The document's title; null when it is not known. */
  title: string | null;
  /** The document's text with the changes in it, to copy; empty when there is none to give. */
  text: string;
};

const listeners = new Set<(lost: LostChanges) => void>();

/** Calls `tell` for each document whose last changes were lost; returns the unsubscribe. */
export function onChangesLost(tell: (lost: LostChanges) => void): () => void {
  listeners.add(tell);
  return () => { listeners.delete(tell); };
}

export function sayChangesLost(lost: LostChanges): void {
  for (const listener of listeners) listener(lost);
}

export const changesLostMessage = ({ title }: LostChanges) =>
  `The last changes to ${title?.trim() ? `“${title.trim()}”` : 'a document'} were not saved, and can’t be saved any more.`;
