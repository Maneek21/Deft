import { z } from 'zod';
import { withoutTaskAssignmentMetadata } from './task-assignment-revision.js';
import { taskPrioritySchema } from './task-priority.js';

/** The values a page knows a field may hold. */
const oneOf = <T extends z.ZodType>(value: T) => z.array(value).min(1).max(50).optional();
const text = z.string().nullable();
/** An empty text is no date, as in the change itself. */
const date = z.string().refine((value) => !value || !Number.isNaN(new Date(value).getTime())).nullable();
const repeat = z.enum(['daily', 'weekly', 'biweekly', 'monthly']).nullable();
const notEmpty = (value: object) => Object.keys(value).length > 0;

/** For fields with one value. The description has a version check of its own. */
export const expectedTaskValuesSchema = z.object({
  title: oneOf(z.string()),
  status: oneOf(z.string()),
  priority: oneOf(taskPrioritySchema),
  assignee_id: oneOf(text),
  due_date: oneOf(date),
  start_date: oneOf(date),
  estimation: oneOf(text),
  recurrence: oneOf(repeat),
  metadata: z.record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).min(1).max(50)).refine(notEmpty).optional(),
}).strict().refine(notEmpty);

export type ExpectedTaskValues = z.infer<typeof expectedTaskValuesSchema>;
type Values = Record<string, unknown>;

const DATES = new Set(['due_date', 'start_date']);
const plain = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Values : {});

function same(field: string, held: unknown, value: unknown): boolean {
  if (DATES.has(field)) {
    // As the change itself reads them: an empty text is no date.
    const at = (date: unknown) => (date ? new Date(date as string | Date).getTime() : null);
    return at(held) === at(value);
  }
  // An empty assignee is none.
  if (field === 'assignee_id') return (held || null) === ((typeof value === 'string' ? value.trim() : value) || null);
  return JSON.stringify(held ?? null) === JSON.stringify(value ?? null);
}

/** Whether `change` names every field that `expected` does. */
export function expectedFitsChange(expected: ExpectedTaskValues, change: Values): boolean {
  const { metadata, ...fields } = expected;
  return Object.keys(fields).every((field) => change[field] !== undefined)
    && Object.keys(metadata ?? {}).every((id) => Object.hasOwn(plain(change.metadata), id));
}

/**
 * The fields of `task` that hold neither a value that is expected nor the new one, with what they hold; null when there
 * is none. What the server keeps for itself in the metadata counts as absent.
 */
export function unexpectedTaskValues(task: Values, expected: ExpectedTaskValues, change: Values): Values | null {
  const { metadata, ...fields } = expected;
  const shown = withoutTaskAssignmentMetadata(task);
  const differs = (field: string, held: unknown, values: unknown[] | undefined, next: unknown) => ![...(values ?? []), next].some((value) => same(field, held, value));
  const found: Values = {};
  for (const [field, values] of Object.entries(fields)) if (differs(field, shown[field], values, change[field])) found[field] = shown[field] ?? null;
  const held = plain(shown.metadata), next = plain(change.metadata);
  // The name of a field of a project never stands for one of its own.
  const own = Object.entries(metadata ?? {}).filter(([id, values]) => differs('metadata', Object.hasOwn(held, id) ? held[id] : null, values, next[id]));
  if (own.length > 0) found.metadata = Object.fromEntries(own.map(([id]) => [id, Object.hasOwn(held, id) ? held[id] : null]));
  return Object.keys(found).length > 0 ? found : null;
}

/** The fields that `compared` names and `task` holds as `change` would write them. */
export function alreadyHeldFields(task: Values, compared: Values, change: Values): string[] {
  return Object.keys(compared).filter((field) => change[field] !== undefined && field !== 'metadata' && same(field, task[field], change[field]));
}

/** Those of `things` that `task` holds as `change` would write them; a field of the project is `metadata.<id>`. */
export function heldThings(task: Values, things: string[], change: Values): string[] {
  const held = plain(withoutTaskAssignmentMetadata(task).metadata), next = plain(change.metadata);
  return things.filter((thing) => {
    if (!thing.startsWith('metadata.')) return same(thing, task[thing], change[thing]);
    const id = thing.slice('metadata.'.length);
    return same('metadata', Object.hasOwn(held, id) ? held[id] : null, next[id]);
  });
}
