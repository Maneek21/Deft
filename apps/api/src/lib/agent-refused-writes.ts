// The writes that Defty tried to propose and that were turned down. A note at the end of its answer names them, and says how to go on.
export type Write = { action: string; params?: unknown };

const paramsOf = ({ params }: Write): Record<string, unknown> => params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
const texts = (...values: unknown[]) => values.flat().filter((value): value is string => typeof value === 'string' && value.trim() !== '').map((value) => value.trim());

const TASKS = ['task_identifier', 'task_id', 'task_identifiers', 'task_ids', 'source_task_identifier', 'target_task_identifier'];
/** The fields that say where a write goes. */
const PLACES = ['space_id', 'space_name', 'parent_message_id', 'document_id', 'record_id', 'resource_id', 'slug', 'note_id', 'decision_id'];
const TASK_KEY = /^(?=\d*[A-Z])[A-Z\d]+-\d+$/i;
const MENTIONS = /\[\[deft:[a-z_]{1,20}:[^\]]{0,300}\]\]/g;
type TaskKey = { id: string; identifier: string };

/** Cells of a sheet are proposed and stored as an edit of its document. */
const actionOf = ({ action }: Write) => action === 'write_sheet_cells' ? 'edit_document' : action;
const tasksOf = (write: Write, tasks: TaskKey[]) => texts(...TASKS.map((name) => paramsOf(write)[name])).map((value) => tasks.find((task) => task.id === value)?.identifier ?? value.replace(/^#/, '').toUpperCase());
/** Letters and digits only: a room or a page can be written with or without its marks. */
const placesOf = (write: Write) => PLACES.flatMap((name) => texts(paramsOf(write)[name]).map((value) => ({ name, value: value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '') })));
const wordsOf = (write: Write, name: string) => texts(paramsOf(write)[name]).join('').replace(MENTIONS, '').replace(/\s+/g, '').toLowerCase();

/** Whether `other` is surely about another target than `write`. When it could be the same one, it is not. */
export function surelyOther(write: Write, other: Write, tasks: TaskKey[] = []): boolean {
  if (actionOf(write) !== actionOf(other)) return true;
  const mine = tasksOf(write, tasks), theirs = tasksOf(other, tasks);
  // A task id that has no key here could be any task.
  if (theirs.length && theirs.every((key) => TASK_KEY.test(key)) && mine.some((key) => TASK_KEY.test(key) && !theirs.includes(key))) return true;
  const from = placesOf(write), to = placesOf(other);
  if (from.some(({ name }) => to.some((place) => place.name === name))) return !from.some(({ value }) => to.some((place) => place.value === value));
  if (mine.length || theirs.length || from.length || to.length) return false;
  const name = ['title', 'content'].find((field) => [write, other].every((one) => texts(paramsOf(one)[field]).length));
  if (!name) return false;
  const words = wordsOf(write, name), others = wordsOf(other, name);
  return !words.includes(others) && !others.includes(words);
}

/** The action in words, with the task or the room only when the request itself holds that word. */
function nameOf(write: Write, request: string, tasks: TaskKey[]): string {
  const params = paramsOf(write), rooms = texts(params.space_name).map((name) => `#${name.replace(/^#/, '')}`);
  const keys = texts(...Object.values(params)).map((value) => tasks.find((task) => task.id === value)?.identifier ?? value).filter((value) => TASK_KEY.test(value));
  const held = [...new Set([...rooms, ...keys].map((word) => word.toUpperCase()))].filter((word) => /^#?[\w-]+$/.test(word))
    .flatMap((word) => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, 'i').exec(request)?.[0] ?? []).map((word) => word.startsWith('#') ? word : word.toUpperCase());
  return `${write.action.split('__').pop()!.replaceAll('_', ' ')}${held.length ? ` (${held.join(', ')})` : ''}`;
}

const NOTE = /(?:^|\n\n)(?=(?:This step is|These steps are) not on a card yet:\n- )/;

/** The end of a reply that names the writes without a card, and how to go on. Empty when there are none. */
export function refusedWritesNote(refused: Write[], request: string, tasks: TaskKey[] = []): string {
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
