import { z } from 'zod';

/** When a change was made, in the count of one browser: `at` grows with each change made there, also over a reload. */
export const changeOrderSchema = z.object({ browser: z.string().min(1).max(64), at: z.number().int().nonnegative() });
export type ChangeOrder = z.infer<typeof changeOrderSchema>;
type Who = { orgId: string; userId: string };
type Values = Record<string, unknown>;

/** The fields with one value: the last one chosen counts. */
const FIELDS = ['title', 'status', 'priority', 'assignee_id', 'due_date', 'start_date', 'estimation', 'recurrence'];
const CUSTOM = 'metadata.';
/** No id of a field is longer; a longer one is not remembered, so that what is remembered stays small. */
const LONGEST_ID = 200;
/** What `change` names of these, a field of the project as `metadata.<id>`. */
export const orderedThings = (change: Values): string[] => [
  ...FIELDS.filter((field) => change[field] !== undefined),
  ...Object.keys((change.metadata ?? {}) as Values).filter((id) => id.length <= LONGEST_ID).map((id) => `${CUSTOM}${id}`),
];

/** Takes `things` out of a change and out of the values it expects. */
export function withoutThings(change: Values, things: ReadonlySet<string>): void {
  const drop = (values: Values) => {
    for (const thing of things) if (!thing.startsWith(CUSTOM)) delete values[thing];
    if (!values.metadata) return;
    values.metadata = Object.fromEntries(Object.entries(values.metadata).filter(([id]) => !things.has(`${CUSTOM}${id}`)));
    if (Object.keys(values.metadata as Values).length === 0) delete values.metadata;
  };
  drop(change);
  // The place was one in that column.
  if (things.has('status')) for (const field of ['sort_order', 'after_task_id']) delete change[field];
  if (!change.expected) return;
  drop(change.expected as Values);
  if (Object.keys(change.expected as Values).length === 0) delete change.expected;
}

/**
 * The newest change of each field that a person's browser was told is saved, or needed no saving. An older one of the
 * same person and browser that arrives after it is not written. It only holds back, never lets through. In memory:
 * when the server stops, so do the requests under way.
 */
export function createTaskChangeOrder({ most = 20_000, keptMs = 10 * 60_000, now = Date.now }: { most?: number; keptMs?: number; now?: () => number } = {}) {
  /** The oldest entry first. */
  const newest = new Map<string, { at: number; until: number }>();
  const ending = new Map<string, Promise<void>>();
  const keyOf = (who: Who, { browser }: ChangeOrder, taskId: string, thing: string) =>
    JSON.stringify([who.orgId, who.userId, browser, taskId, thing]);
  return {
    /** Those of `things` of which something later was made. */
    later(who: Who, order: ChangeOrder, taskId: string, things: string[]): Set<string> {
      return new Set(things.filter((thing) => {
        const one = newest.get(keyOf(who, order, taskId, thing));
        return one !== undefined && one.until > now() && one.at > order.at;
      }));
    },
    /** Once the change has committed, and before the turn ends. */
    note(who: Who, order: ChangeOrder, taskId: string, things: string[]): void {
      for (const thing of things) {
        const key = keyOf(who, order, taskId, thing);
        const at = Math.max(order.at, newest.get(key)?.at ?? 0);
        newest.delete(key);
        newest.set(key, { at, until: now() + keptMs });
      }
      for (const [key, { until }] of newest) {
        if (newest.size <= most && until > now()) break;
        newest.delete(key);
      }
    },
    /**
     * With the rows of these tasks locked: waits until whoever held them before has noted what became of it, which is a
     * moment after its commit. Ends with what is called when this one is over too, committed or not.
     */
    async turn(taskIds: string[]): Promise<() => void> {
      await Promise.all(taskIds.map((id) => ending.get(id)));
      let over!: () => void;
      const mine = new Promise<void>((resolve) => { over = resolve; });
      for (const id of taskIds) ending.set(id, mine);
      return () => {
        for (const id of taskIds) if (ending.get(id) === mine) ending.delete(id);
        over();
      };
    },
    size: () => newest.size,
  };
}

export const taskChangeOrder = createTaskChangeOrder();
