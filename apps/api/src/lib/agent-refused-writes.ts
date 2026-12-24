// The writes that Defty tried to propose and that were turned down. A note at the end of its answer names them, and says how to go on.
export type Write = { action: string; params?: unknown };

const paramsOf = ({ params }: Write): Record<string, unknown> => params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
const texts = (...values: unknown[]) => values.flat().filter((value): value is string => typeof value === 'string' && value.trim() !== '').map((value) => value.trim());

/** What says which target a write has, the surest first. */
const TASKS = ['task_identifier', 'task_id', 'task_identifiers', 'task_ids', 'source_task_identifier', 'target_task_identifier'];
const TARGETS = [TASKS, ['space_id', 'space_name', 'parent_message_id', 'document_id', 'record_id', 'resource_id', 'slug', 'note_id', 'decision_id'], ['title'], ['content']];
/** All that the model wrote, without the fields that are added to it. */
const whole = (write: Write) => JSON.stringify({ ...paramsOf(write), idempotency_key: undefined, source_message_id: undefined });

/** Whether `later` is the same action on the same target as `write`. */
export function sameTarget(write: Write, later: Write): boolean {
  if (write.action !== later.action) return false;
  for (const names of TARGETS) {
    const [mine, theirs] = [write, later].map((one) => texts(...names.map((name) => paramsOf(one)[name])).map((value) => value.replace(/^#/, '').toLowerCase())) as [string[], string[]];
    // Every task has to be there again. A room or a page can be written by its id, its name or both.
    if (mine.length && theirs.length) return names === TASKS ? mine.every((value) => theirs.includes(value)) : mine.some((value) => theirs.includes(value));
  }
  return whole(write) === whole(later);
}
/** Whether both are the very same write. */
export const sameWrite = (one: Write, other: Write): boolean => one.action === other.action && whole(one) === whole(other);

/** The action in words, with the task or the room only when the request itself holds that word. */
function nameOf(write: Write, request: string, tasks: Array<{ id: string; identifier: string }>): string {
  const params = paramsOf(write), rooms = texts(params.space_name).map((name) => `#${name.replace(/^#/, '')}`);
  const keys = texts(...Object.values(params)).map((value) => tasks.find((task) => task.id === value)?.identifier ?? value).filter((value) => /^(?=\d*[A-Z])[A-Z\d]+-\d+$/i.test(value));
  const held = [...new Set([...rooms, ...keys].map((word) => word.toUpperCase()))].filter((word) => /^#?[\w-]+$/.test(word))
    .flatMap((word) => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, 'i').exec(request)?.[0] ?? []).map((word) => word.startsWith('#') ? word : word.toUpperCase());
  return `${write.action.split('__').pop()!.replaceAll('_', ' ')}${held.length ? ` (${held.join(', ')})` : ''}`;
}

const NOTE = /(?:^|\n\n)(?=(?:This step is|These steps are) not on a card yet:\n- )/;

/** The end of a reply that names the writes without a card, and how to go on. Empty when there are none. */
export function refusedWritesNote(refused: Write[], request: string, tasks: Array<{ id: string; identifier: string }> = []): string {
  const steps = [...new Set(refused.map((write) => nameOf(write, request, tasks)))];
  if (!steps.length) return '';
  const lines = steps.slice(0, 10).map((step) => `- ${(step.length > 160 ? `${step.slice(0, 159).trimEnd()}…` : step).replace(/[\\`*_~[\]<>]/g, '\\$&')}`);
  if (steps.length > 10) lines.push(`- and ${steps.length - 10} more`);
  const [head, end] = steps.length > 1 ? ['These steps are not on a card yet', 'Ask me for them again, one at a time.'] : ['This step is not on a card yet', 'Ask me for it again on its own.'];
  return `${head}:\n${lines.join('\n')}\n\n${end}`;
}

/** A reply, and the note at its end. What rewrites a reply leaves the note as it is. */
export function splitStepsNote(content: string): [body: string, note: string] {
  const at = NOTE.exec(content);
  return at ? [content.slice(0, at.index), content.slice(at.index + at[0].length)] : [content, ''];
}
export const withStepsNote = (body: string, note: string): string => note ? [body, note].filter(Boolean).join('\n\n') : body;
