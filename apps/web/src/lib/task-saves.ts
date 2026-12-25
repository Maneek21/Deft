/**
 * What the server saved of a task, told to every place on the page that shows the task now: its row in the list and
 * the panel that is open. The answer can come, or "Try again" be pressed, long after the panel that asked has closed.
 */
export type TaskSave = {
  id: string;
  /** From `taskChangeSent()`, taken when the change was sent. */
  sent: number;
  /** The fields as they are saved. */
  fields?: Record<string, unknown>;
  /** The server had these values already and answered with nothing else: an open task is read again instead. */
  unchanged?: boolean;
  /** One label that is on the task now, or off it. */
  label?: { id: string; name: string; color: string; on: boolean };
};

let count = 0;
/** The place of this moment among the changes sent from this page. */
export const taskChangeSent = () => (count += 1);

const places = new Set<(save: TaskSave) => void>();
export function onTaskSaved(place: (save: TaskSave) => void): () => void {
  places.add(place);
  return () => { places.delete(place); };
}
export function tellTaskSaved(save: TaskSave) {
  for (const place of [...places]) place(save);
}

/** What `save` changes of a task that has `labels` now. */
export function savedParts(labels: ReadonlyArray<{ id: string; name: string; color: string }>, { fields, label }: TaskSave): Record<string, unknown> {
  if (!label) return { ...fields };
  const { on, ...one } = label;
  return { ...fields, labels: [...labels.filter((other) => other.id !== one.id), ...(on ? [one] : [])] };
}
