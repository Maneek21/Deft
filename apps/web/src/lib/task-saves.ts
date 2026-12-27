import { shownToasts, withdrawToast } from '@/components/toast';
import { changeOrder } from './change-order';
import { getActiveSessionCacheScope } from './session-cache';
import { onSessionEnd } from './session-local-data';
import { onUnsavedAsked } from './unsaved-changes';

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
  /** When the server says the task was changed last, as of this answer. */
  version?: string;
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

type Shown = { labels: ReadonlyArray<{ id: string; name: string; color: string }>; metadata?: unknown; updated_at?: string };
/** What `save` changes of a task that is shown as `task` now. */
export function savedParts(task: Shown, { row, fields, names, custom, label, version }: TaskSave): Values {
  const parts: Values = { ...row, ...fields, ...names };
  if (!row && version && task.updated_at && Date.parse(version) > Date.parse(task.updated_at)) parts.updated_at = version;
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
// The changes of one task are sent one after the other, in the order they were made, so that the server ends on the last.

/** How long a change that is not answered holds the next one of its task. */
const HOLDS_NEXT_MS = 15_000;

/**
 * What the last change that was saved left on the server: the value, and when the task was changed then. Nothing was
 * written (0) when the task held the value already: a change sent before can still arrive, and take its place.
 */
type Last = { value: unknown; at: number; again?: (replaces: ExpectedValues) => void };

type Changes = {
  /** How many are on their way. With none left the task is forgotten here. */
  running: number;
  /** When the last answer that saved something came, and when the last read that is on the screen began. */
  answered: number;
  read: number;
  /** Two of them crossed, so the task is read again after the last one. */
  crossed: boolean;
  /** The last change of each thing that was made, and the last one that was saved. */
  things: Map<string, { made: number; saved: number; last?: Last }>;
  /** Ends when no change made so far holds the next one any more. */
  free?: Promise<unknown>;
};
let changes = new Map<string, Changes>();
let scope: string | null = null;

/** What the server may hold of one field of a task, as far as this page knows. */
type Known = {
  /** What it answered last, until a read that began later is on the screen. */
  held?: { at: number; value: unknown };
  /** The values sent from here that are not answered, by when they were made. They can still arrive. */
  sent: Map<number, unknown>;
  /** The changes made here that are not over, each with the values it may replace. */
  open: Set<{ made: number; value: unknown; replaces: unknown[] }>;
};
let fields = new Map<string, Map<string, Known>>();
/** The fields with one value. The description has a version check of its own; labels and places are no values. */
const ONE_VALUE = new Set(['title', 'status', 'priority', 'assignee_id', 'due_date', 'start_date', 'estimation', 'recurrence']);
const CUSTOM = 'metadata.';
/** What `values` have for a thing of a task; null for nothing. */
export const valueOf = (values: Values | null | undefined, thing: string): unknown =>
  (thing.startsWith(CUSTOM) ? (values?.metadata as Values | null | undefined)?.[thing.slice(CUSTOM.length)] : values?.[thing]) ?? null;
const sameValue = (thing: string, one: unknown, other: unknown) => (thing.endsWith('_date') && one && other
  ? Date.parse(String(one)) === Date.parse(String(other)) : JSON.stringify(one ?? null) === JSON.stringify(other ?? null));
function knownOf(id: string, thing: string): Known {
  const task = fields.get(id) ?? new Map<string, Known>();
  fields.set(id, task);
  const one = task.get(thing) ?? { sent: new Map(), open: new Set() };
  task.set(thing, one);
  return one;
}

onSessionEnd(() => { changes = new Map(); fields = new Map(); });
onUnsavedAsked(() => [...current().keys()].map((id) => ({ kind: 'task', id })));
/** Those of the person and workspace on the screen; nothing of another session counts. */
function current(): Map<string, Changes> {
  const now = getActiveSessionCacheScope();
  if (now !== scope) { scope = now; changes = new Map(); fields = new Map(); }
  return changes;
}

/** Whether a change of one thing of a task is on its way, or may still arrive. */
export const onItsWay = (id: string, thing: string): boolean => {
  current();
  const known = fields.get(id)?.get(thing);
  return Boolean(known && (known.open.size > 0 || known.sent.size > 0));
};
/** What was chosen last for one thing of a task, while that is on its way. */
export function chosenNow(id: string, thing: string): { value: unknown } | undefined {
  const saved = current().get(id)?.things.get(thing)?.saved ?? 0;
  const newest = [...fields.get(id)?.get(thing)?.open ?? []].at(-1);
  return newest && newest.made > saved ? { value: newest.value } : undefined;
}

/** For each field the values it may hold, as the server takes them. */
export type ExpectedValues = { [field: string]: unknown[] | { [field: string]: unknown[] } | undefined; metadata?: { [field: string]: unknown[] } };

export const thingsOf = ({ metadata, ...fields }: Values): string[] => [...Object.keys(fields), ...Object.keys((metadata ?? {}) as Values).map((id) => `metadata.${id}`)];
/** The name of the message that says one thing of a task was not saved (toast `once`). */
export const unsavedNotice = (id: string, thing: string) => `${UNSAVED_NOTICE}${id}:${thing}`;
const UNSAVED_NOTICE = 'task-unsaved:';
// What was chosen or written and not saved is in its message, which can send it again.
onUnsavedAsked(() => shownToasts().filter((name) => name.startsWith(UNSAVED_NOTICE))
  .map((name) => ({ kind: 'task', id: name.slice(UNSAVED_NOTICE.length).split(':')[0]! })));
/** The name of the one that says it cannot be saved: its project was deleted, so nothing waits. */
const refusedNotice = (id: string, thing: string) => `task-refused:${id}:${thing}`;
/** Whether the same change would be refused again, whatever is tried. */
export const isRefusedForGood = (code: unknown): boolean => code === 'PROJECT_DELETED';
/** The name for the message about this refusal. One that offered the change again goes when that is of no use any more. */
export function noticeOfRefusal(id: string, thing: string, code: unknown): string {
  if (!isRefusedForGood(code)) return unsavedNotice(id, thing);
  withdrawToast(unsavedNotice(id, thing));
  return refusedNotice(id, thing);
}
/** The name of the one that says it is saved after all. */
export const savedNotice = (id: string, thing: string) => `task-saved:${id}:${thing}`;

/**
 * Says that this person changes `things` of a task now, and sends it in its turn (`send`). It ends with `saved` or
 * `failed`; what is called after the first of them does nothing. `change` is what is sent, `shown` the task as the
 * person saw it, and `replaces` the values that it may replace when that was settled before (`expected`). `again` sends
 * it once more, in place of the value that it is told: an older change arrived after it.
 */
export function startTaskChange(id: string, things: string[], { change, shown, replaces, again }: { change?: Values; shown?: Values; replaces?: ExpectedValues; again?: (replaces: ExpectedValues) => void } = {}) {
  const task: Changes = current().get(id) ?? { running: 0, answered: 0, read: 0, crossed: false, things: new Map() };
  current().set(id, task);
  const made = taskChangeSent();
  /** Its place among the answers and reads: from when it is sent. */
  let sent = made;
  task.running += 1;
  const own = things.map((thing) => {
    const one = task.things.get(thing) ?? { made: 0, saved: 0 };
    one.made = made;
    task.things.set(thing, one);
    return { thing, one };
  });
  const values = !change ? [] : things.filter((thing) => ONE_VALUE.has(thing) || thing.startsWith(CUSTOM)).map((thing) => {
    const known = knownOf(id, thing);
    const before = replaces ? valueOf(replaces, thing) as unknown[] | null : known.held ? [known.held.value] : shown ? [valueOf(shown, thing)] : null;
    const value = valueOf(change, thing);
    const mine = { made, value, replaces: before ?? [] };
    known.open.add(mine);
    return { thing, known, mine, value, says: before !== null };
  });
  /** `unsure`: it may have arrived, or arrive later. */
  const letGo = (unsure: boolean) => {
    for (const { known, mine } of values) {
      known.open.delete(mine);
      if (!unsure) known.sent.delete(made);
    }
  };
  const counts = () => current().get(id) === task;
  const signedIn = () => counts() && scope !== null;
  let state: 'waiting' | 'sent' | 'ended' = 'waiting';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const begin = () => {
    if (state !== 'waiting') return;
    state = 'sent';
    sent = taskChangeSent();
    for (const { known, value } of values) known.sent.set(made, value);
    timer = setTimeout(release, HOLDS_NEXT_MS);
  };
  const before = task.running > 1 ? task.free : undefined;
  // A page that goes away sends at once what still waits.
  const turn = before && new Promise<void>((resolve) => {
    const leaving = typeof window === 'undefined' ? null : window;
    const come = () => { leaving?.removeEventListener('pagehide', come); begin(); resolve(); };
    leaving?.addEventListener('pagehide', come);
    void before.then(come);
  });
  task.free = before ? Promise.all([before, released]) : released;
  if (!turn) begin();
  /** False when it had ended already. */
  const close = () => {
    if (state === 'ended') return false;
    state = 'ended';
    clearTimeout(timer);
    release();
    return counts();
  };
  const end = () => {
    task.running -= 1;
    if (task.running === 0) current().delete(id);
    return task.running === 0 && task.crossed;
  };
  const failed = (unsure = false): boolean => {
    letGo(unsure);
    if (!close()) return false;
    task.crossed ||= task.answered > sent;
    if (end()) tell({ id, sent, again: true });
    return own.every(({ one }) => one.made === made);
  };
  return {
    /** Its place among this person's changes, for the server. */
    order: change && changeOrder(),
    /** When the changes of this task made before are answered; undefined when there is none. */
    turn,
    /**
     * Sends it in its turn, or at once with `now`. Undefined when it is not sent any more: something later was made of
     * the same things, or nobody is signed in any more. Every step of a status is sent: from the one before the first of them
     * the last may not be allowed.
     */
    send<T>(request: () => Promise<T>, now = false): Promise<T | undefined> {
      const go = () => {
        begin();
        if (signedIn() && (things.includes('status') || !(own.length > 0 && own.every(({ one }) => one.made > made)))) return request();
        failed();
        return Promise.resolve(undefined);
      };
      return now || !turn || state === 'sent' ? go() : turn.then(go);
    },
    /**
     * It is saved: shows what may be shown of it, and takes away the messages about these things, unless "Try again" in
     * one of them did it, which closes its own. True when there was such a message. `held`: the row of the answer, or that
     * the server had it already, for one that shows its answer itself.
     */
    saved(answer?: Omit<TaskSave, 'id' | 'sent' | 'again'>, tryAgain = false, held: Pick<TaskSave, 'row' | 'unchanged'> = answer ?? {}): boolean {
      letGo(false);
      if (!close()) return false;
      const alone = task.answered < sent;
      const newest = own.every(({ one }) => one.saved < made);
      for (const { one } of own) if (one.saved < made) { one.saved = made; one.last = undefined; }
      task.crossed ||= !alone;
      const { row, ...rest } = newest && answer ? answer : {};
      const whole = alone && task.read < sent;
      task.answered = taskChangeSent();
      // The whole row is on the screen now, and counts like a read.
      if (whole && row) for (const known of fields.get(id)?.values() ?? []) known.held = undefined;
      const version = typeof held.row?.updated_at === 'string' ? held.row.updated_at : undefined;
      /** This change did not write it: the task held it already, maybe chosen by somebody else, or something later stands. */
      const kept = (thing: string) => held.unchanged === true || (held.row?.unchanged_fields as string[] | undefined)?.includes(thing) === true;
      const takenBack: (() => void)[] = [];
      for (const { thing, known, value } of values) {
        const now = thing.startsWith(CUSTOM) ? answer?.custom ?? held.row?.metadata as Values | null | undefined : answer?.fields ?? held.row;
        const name = thing.startsWith(CUSTOM) ? thing.slice(CUSTOM.length) : thing;
        const here = now && name in now ? now[name] ?? null : value;
        const one = task.things.get(thing)!;
        const { last } = one;
        const at = kept(thing) ? 0 : version ? Date.parse(version) : undefined;
        // Written after the last choice, which came first and found nothing to do.
        const late = !newest && last !== undefined && at !== undefined && at > last.at && !sameValue(thing, here, last.value);
        if (one.saved === made && at !== undefined) one.last = { value: here, at, again };
        if (late && one.made === one.saved && last.again) takenBack.push(() => last.again!(thing.startsWith(CUSTOM) ? { metadata: { [name]: [here] } } : { [thing]: [here] }));
        if (!kept(thing)) for (const earlier of [...known.sent.keys()]) if (earlier < made) known.sent.delete(earlier);
        if (newest || late) known.held = { at: task.answered, value: here };
        if (newest || late) for (const later of known.open) if (later.made > made) later.replaces = [here];
      }
      const readAgain = end();
      const { updated_at } = answer?.row ?? {};
      if (answer || readAgain) tell({ id, sent, ...rest, ...(whole && row && { row }), ...(typeof updated_at === 'string' && { version: updated_at }), ...(readAgain && { again: readAgain }) });
      for (const send of takenBack) send();
      return !tryAgain && own.filter(({ thing, one }) => one.made === made && [unsavedNotice, refusedNotice].map((name) => withdrawToast(name(id, thing))).some(Boolean)).length > 0;
    },
    /**
     * The values each field may hold when this change arrives, as the server takes them (`expected`): what was read or
     * answered last, and what was sent from here before it without an answer. After it failed (`now`), also its own.
     */
    expected(now = false): ExpectedValues | undefined {
      const all: ExpectedValues = {};
      for (const { thing, known, mine, says } of values) {
        // After "Use mine" only what the message named.
        const sent = replaces ? [] : [...known.sent].filter(([at]) => at < made || (now && at === made)).map(([, one]) => one);
        const list = [...mine.replaces, ...sent.slice(-20)].filter((one, at, every) => every.indexOf(one) === at);
        if (!says || list.some((one) => typeof one === 'object' && one !== null)) continue;
        if (thing.startsWith(CUSTOM)) all.metadata = { ...all.metadata, [thing.slice(CUSTOM.length)]: list };
        else all[thing] = list;
      }
      return Object.keys(all).length > 0 ? all : undefined;
    },
    /** It is not saved. True when that is worth saying: nothing later was made of it. `unsure`: no answer came. */
    failed,
  };
}

/** Tasks that were read are on the screen: an answer to a change sent before that read began is older. */
export function tasksRead(ids: Iterable<string>, began: number) {
  const now = current();
  if (now.size > 0 || fields.size > 0) for (const id of ids) {
    const task = now.get(id);
    if (task) task.read = Math.max(task.read, began);
    for (const known of fields.get(id)?.values() ?? []) if (known.held && known.held.at < began) known.held = undefined;
  }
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
