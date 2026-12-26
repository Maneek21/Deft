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

/** `document` names it for `takeBackLostChanges`. */
export function sayChangesLost(lost: LostChanges, document: string): void {
  for (const { tell } of listeners) tell(lost, document);
}

export function takeBackLostChanges(document: string): void {
  for (const { takeBack } of listeners) takeBack?.(document);
}

export const changesLostMessage = ({ title }: LostChanges) =>
  `The last changes to ${title?.trim() ? `“${title.trim()}”` : 'a document'} were not saved, and can’t be saved any more.`;
