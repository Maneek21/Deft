/**
 * What the server has not confirmed yet and only this tab holds, whatever page is open. Each place that keeps such
 * changes says what it has, so that a person who chooses to log out is asked first. On its own: whoever asks loads
 * nothing of live editing.
 */
import { keptDraftPlaces } from './chat-drafts';

export type Unsaved = { kind: 'document'; title: string | null } | { kind: 'task'; id: string } | { kind: 'comment' } | { kind: 'page' } | { kind: 'event' } | { kind: 'record' } | { kind: 'message' } | { kind: 'edit' };

/** The start of the place of a kept description (lib/chat-drafts.ts); the id of its task follows. */
export const DESCRIPTION_DRAFT = 'task-description:';

// A description that is kept in this tab is not saved, also when its task is closed or the page was loaded again.
const places = new Set<() => Unsaved[]>([() => keptDraftPlaces(DESCRIPTION_DRAFT).map((id) => ({ kind: 'task', id }))]);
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
    unsaved.some((one) => one.kind === 'event') && 'An event in the calendar is not saved yet.',
    unsaved.some((one) => one.kind === 'record') && 'A record of an app is not saved yet.',
    unsaved.some((one) => one.kind === 'comment') && 'A comment on a task is not sent yet.',
    unsaved.some((one) => one.kind === 'message') && 'A message is not sent yet.',
    unsaved.some((one) => one.kind === 'edit') && 'A change to a message is not saved yet.',
  ].filter(Boolean).join(' ');
}
