/**
 * What the server has not confirmed yet and only this tab holds, whatever page is open. Each place that keeps such
 * changes says what it has, so that a person who chooses to log out is asked first. On its own: whoever asks loads
 * nothing of live editing.
 */
export type Unsaved = { kind: 'document'; title: string | null } | { kind: 'task'; id: string } | { kind: 'page' } | { kind: 'message' };

const places = new Set<() => Unsaved[]>();
/** `has` answers at any time what is not saved in this place. Returns how to stop. */
export function onUnsavedAsked(has: () => Unsaved[]): () => void {
  places.add(has);
  return () => { places.delete(has); };
}
export const unsavedNow = (): Unsaved[] => [...places].flatMap((has) => has());

/** What is not saved, in a sentence for each kind. A document is named by its title, never by what is in it. */
export function unsavedText(unsaved: Unsaved[]): string {
  const documents = unsaved.filter((one) => one.kind === 'document');
  const tasks = new Set(unsaved.flatMap((one) => (one.kind === 'task' ? [one.id] : []))).size;
  const title = documents[0]?.title?.trim();
  return [
    documents.length === 1 && `The change in ${title ? `“${title}”` : 'a document'} is not saved yet.`,
    documents.length > 1 && `Changes in ${documents.length} documents are not saved yet.`,
    tasks > 0 && `${tasks === 1 ? 'A change to a task is' : `Changes to ${tasks} tasks are`} not saved yet.`,
    unsaved.some((one) => one.kind === 'page') && 'What you wrote in Knowledge is not saved yet.',
    unsaved.some((one) => one.kind === 'message') && 'A message is not sent yet.',
  ].filter(Boolean).join(' ');
}
