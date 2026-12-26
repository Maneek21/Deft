import { withdrawToast } from '@/components/toast';
import { getActiveSessionCacheScope } from './session-cache';
import { onSessionEnd } from './session-local-data';

type Values = Record<string, unknown>;

/**
 * What the server saved of a task, told to every place on the page that shows the task now: its row in the list and
 * the panel that is open. The answer can come, or "Try again" be pressed, long after the panel that asked has closed.
 */
export type TaskSave = {
  id: string;
  /** The number of the change, from `taskChangeSent()`. */
  sent: number;
  /** The whole row of the answer, unless something newer of the task is on the screen. */
  row?: Values;
  /** The fields that were changed, as they are saved, and the names that go with them. */
  fields?: Values;
  names?: Values;
  /** The project's own fields that were changed, by id. */
  custom?: Values;
  /** The server had these values already and answered with nothing else: an open task is read again instead. */
  unchanged?: boolean;
  /** One label that is on the task now, or off it. */
  label?: { id: string; name: string; color: string; on: boolean };
  /** Changes crossed on their way: only a new read says what the server holds. */
  again?: boolean;
};

let count = 0;
/** The place of this moment among the changes sent from this page. */
export const taskChangeSent = () => (count += 1);

const places = new Set<(save: TaskSave) => void>();
export function onTaskSaved(place: (save: TaskSave) => void): () => void {
  places.add(place);
  return () => { places.delete(place); };
}
function tell(save: TaskSave) {
  for (const place of [...places]) place(save);
}

type Shown = { labels: ReadonlyArray<{ id: string; name: string; color: string }>; metadata?: unknown };
/** What `save` changes of a task that is shown as `task` now. */
export function savedParts(task: Shown, { row, fields, names, custom, label }: TaskSave): Values {
  const parts: Values = { ...row, ...fields, ...names };
  if (custom) parts.metadata = { ...((row?.metadata ?? task.metadata) as Values | null), ...custom };
  if (label) {
    const { on, ...one } = label;
    parts.labels = [...task.labels.filter((other) => other.id !== one.id), ...(on ? [one] : [])];
  }
  return parts;
}

/** Whether a task as it was read has what `save` changed. */
export function hasSaved(task: Shown, { fields, custom, label }: TaskSave): boolean {
  const has = (here: unknown, wanted: Values = {}) => Object.entries(wanted).every(([key, value]) => JSON.stringify((here as Values | null)?.[key] ?? null) === JSON.stringify(value ?? null));
  return has(task, fields) && has(task.metadata, custom) && (!label || task.labels.some((one) => one.id === label.id) === label.on);
}

// Of two changes of the same thing the one made later counts, whichever panel made it and in whatever order the answers
// come. A thing is a field of a task (`status`), a field of its project (`metadata.<id>`) or a label (`label.<id>`).

type Changes = {
  /** How many are on their way. With none left the task is forgotten here. */
  running: number;
  /** When the last answer that saved something came, and when the last read that is on the screen began. */
  answered: number;
  read: number;
  /** Two of them crossed, so the task is read again after the last one. */
  crossed: boolean;
  /** The last change of each thing that was made, and the last one that was saved. */
  things: Map<string, { made: number; saved: number }>;
};
let changes = new Map<string, Changes>();
let scope: string | null = null;
onSessionEnd(() => { changes = new Map(); });
/** Those of the person and workspace on the screen; nothing of another session counts. */
function current(): Map<string, Changes> {
  const now = getActiveSessionCacheScope();
  if (now !== scope) { scope = now; changes = new Map(); }
  return changes;
}

export const thingsOf = ({ metadata, ...fields }: Values): string[] => [...Object.keys(fields), ...Object.keys((metadata ?? {}) as Values).map((id) => `metadata.${id}`)];
/** The name of the message that says one thing of a task was not saved (toast `once`). */
export const unsavedNotice = (id: string, thing: string) => `task-unsaved:${id}:${thing}`;

/** Says that this person changes `things` of a task now. It ends with one call of `saved` or `failed`. */
export function startTaskChange(id: string, things: string[]) {
  const task: Changes = current().get(id) ?? { running: 0, answered: 0, read: 0, crossed: false, things: new Map() };
  current().set(id, task);
  const sent = taskChangeSent();
  task.running += 1;
  const own = things.map((thing) => {
    const one = task.things.get(thing) ?? { made: 0, saved: 0 };
    one.made = sent;
    task.things.set(thing, one);
    return { thing, one };
  });
  const counts = () => current().get(id) === task;
  const end = () => {
    task.running -= 1;
    if (task.running === 0) current().delete(id);
    return task.running === 0 && task.crossed;
  };
  return {
    /**
     * It is saved: shows what may be shown of it, and takes away the messages about these things, unless "Try again" in
     * one of them did it, which closes its own. True when there was such a message.
     */
    saved(answer?: Omit<TaskSave, 'id' | 'sent' | 'again'>, tryAgain = false): boolean {
      if (!counts()) return false;
      const alone = task.answered < sent;
      const newest = own.every(({ one }) => one.saved < sent);
      for (const { one } of own) one.saved = Math.max(one.saved, sent);
      task.crossed ||= !alone;
      const { row, ...rest } = newest && answer ? answer : {};
      const whole = alone && task.read < sent;
      task.answered = taskChangeSent();
      const again = end();
      if (answer || again) tell({ id, sent, ...rest, ...(whole && row && { row }), ...(again && { again }) });
      return !tryAgain && own.filter(({ thing, one }) => one.made === sent && withdrawToast(unsavedNotice(id, thing))).length > 0;
    },
    /** It is not saved. True when that is worth saying: nothing later was made of it. */
    failed(): boolean {
      if (!counts()) return false;
      task.crossed ||= task.answered > sent;
      if (end()) tell({ id, sent, again: true });
      return own.every(({ one }) => one.made === sent);
    },
  };
}

/** Tasks that were read are on the screen: an answer to a change sent before that read began is older. */
export function tasksRead(ids: Iterable<string>, began: number) {
  const now = current();
  if (now.size > 0) for (const id of ids) { const task = now.get(id); if (task) task.read = Math.max(task.read, began); }
}

/** "Try again" in the message about one thing of a task. It gives way to a later change that is on its way. */
export function tryChangeAgain(id: string, thing: string, send: () => Promise<{ reason: string } | null>): () => Promise<void> {
  let said = taskChangeSent();
  return async () => {
    if ((current().get(id)?.things.get(thing)?.made ?? 0) > said) return;
    const refusal = await send();
    said = taskChangeSent();
    if (refusal) throw new Error(refusal.reason);
  };
}
