// Reads a CSV of tasks: its text encoding, separator and header, which column
// holds what, and what its statuses, priorities and dates mean. It knows
// nothing of the workspace and reads no database (lib/task-imports.ts does).
import { CsvLimitError, parseCsvMatrix } from '@deft/sheet-schema';
import type { TaskPriority, TaskStatus } from './task-priority.js';

export const TASK_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const TASK_FILE_MAX_ROWS = 1_000;
const TASK_FILE_MAX_COLUMNS = 500;
const LIMITS = { maxBytes: TASK_FILE_MAX_BYTES * 2, maxRows: 50_000, maxCols: TASK_FILE_MAX_COLUMNS, maxCellChars: 100_000 };

export const TASK_FILE_FIELDS = ['key', 'title', 'description', 'status', 'priority', 'assignee', 'other_assignees',
  'start_date', 'due_date', 'estimate', 'labels', 'parent_key'] as const;
export type TaskFileField = (typeof TASK_FILE_FIELDS)[number];
/** Fields that several columns may fill together (Jira writes one column for every label). */
export const SHARED_FIELDS: ReadonlySet<TaskFileField> = new Set(['labels', 'other_assignees']);

export class TaskFileError extends Error {
  constructor(readonly code: 'FILE_EMPTY' | 'FILE_UNREADABLE' | 'FILE_TOO_LARGE' | 'FILE_TOO_LONG', message: string) {
    super(message);
    this.name = 'TaskFileError';
  }
  get status(): 400 | 413 { return this.code === 'FILE_TOO_LARGE' ? 413 : 400; }
}

export type TaskFile = {
  headers: string[];
  /** The field each column was guessed to be. */
  guess: Array<TaskFileField | null>;
  /** Columns that name a row beside its key, such as Jira's "Issue id". A parent may be written with one of these. */
  otherKeys: number[];
  /** The file has the headers of Deft's own export. */
  ownExport: boolean;
  /** `line`: where the row starts in the file, counted from 1. `cut`: it had more cells than the header. */
  rows: Array<{ line: number; cells: string[]; cut: boolean }>;
};

/** The headers of Deft's own export, in order. */
export const OWN_EXPORT_HEADERS = ['Key', 'Title', 'Description', 'Status', 'Priority', 'Assignee', 'Other assignees', 'Start date', 'Due date',
  'Estimate', 'Labels', 'Project', 'Parent key', 'Created', 'Updated', 'Completed'] as const;

/** What a column of each field is called, the best name first. */
const COLUMN_NAMES: Record<TaskFileField, readonly string[]> = {
  key: ['key', 'issue key', 'task id', 'task key', 'card id', 'item id', 'id', 'identifier', 'task custom id', 'issue id'],
  title: ['title', 'task name', 'card name', 'item name', 'summary', 'name', 'task title', 'task', 'item', 'subject'],
  description: ['description', 'card description', 'task content', 'task description', 'notes', 'details', 'content', 'body'],
  status: ['status', 'section column', 'list name', 'state', 'stage', 'section', 'column', 'list'],
  priority: ['priority'],
  assignee: ['assignee', 'assignees', 'assigned to', 'members', 'owner', 'person', 'people', 'responsible', 'assignee email'],
  other_assignees: ['other assignees', 'additional assignees', 'collaborators'],
  start_date: ['start date', 'custom field start date', 'timeline start', 'start on', 'start', 'start date text'],
  due_date: ['due date', 'custom field due date', 'due on', 'due', 'deadline', 'timeline end', 'end date', 'due date text', 'date'],
  estimate: ['estimate', 'estimation', 'story points', 'custom field story points', 'custom field story point estimate', 'time estimated text', 'estimated time', 'points'],
  labels: ['labels', 'label', 'tags', 'tag'],
  parent_key: ['parent key', 'parent issue', 'parent task', 'parent id', 'parent'],
};

/** The two columns that no other tool calls so. */
const CLICKUP_NAMES = ['task name', 'task content'] as const;

/** Lower case words with nothing between them but one space. */
const words = (value: string) => value.normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function guessColumns(headers: string[]): Array<TaskFileField | null> {
  const names = headers.map(words);
  const guess: Array<TaskFileField | null> = headers.map(() => null);
  for (const field of TASK_FILE_FIELDS) {
    for (const name of COLUMN_NAMES[field]) {
      const found = names.flatMap((own, at) => (own === name && guess[at] === null ? [at] : []));
      if (found.length === 0) continue;
      for (const at of SHARED_FIELDS.has(field) ? found : found.slice(0, 1)) guess[at] = field;
      break;
    }
  }
  return guess;
}

function decode(bytes: Uint8Array): string {
  if (bytes.byteLength > TASK_FILE_MAX_BYTES) throw new TaskFileError('FILE_TOO_LARGE', 'This file is larger than 5 MB. Split it and import the parts.');
  if (bytes.byteLength === 0) throw new TaskFileError('FILE_EMPTY', 'This file is empty.');
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new TaskFileError('FILE_UNREADABLE', 'This file is saved as UTF-16. Save it as CSV UTF-8 and try again.');
  }
  if (bytes.includes(0)) throw new TaskFileError('FILE_UNREADABLE', 'This is not a CSV file. Export or save it as CSV and try again.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** The separator that is in the most of the first lines, outside quotes; the one used most when that is even. */
function separatorOf(text: string): ',' | ';' | '\t' {
  const all = ['\t', ';', ','] as const;
  const seen = all.map((separator) => ({ separator, lines: 0, times: 0, last: 0 }));
  let quoted = false;
  let line = 1;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (char === '\n' && (line += 1) > 20) break;
    const at = all.indexOf(char as (typeof all)[number]);
    if (at < 0) continue;
    const entry = seen[at]!;
    entry.times += 1;
    if (entry.last !== line) { entry.last = line; entry.lines += 1; }
  }
  // A plain list of titles: only the word on its first line, and the commas below are part of the words.
  const first = text.replace(/^[\r\n]+/, '').split(/[\r\n]/, 1)[0]!;
  if (!/[,;\t]/.test(first) && COLUMN_NAMES.title.includes(words(first))) return '\t';
  const best = seen.sort((a, b) => b.lines - a.lines || b.times - a.times)[0]!;
  return best.times ? best.separator : ',';
}

export function readTaskFile(bytes: Uint8Array): TaskFile {
  const text = decode(bytes);
  const lines: number[] = [];
  let matrix: string[][];
  try {
    matrix = parseCsvMatrix(text, { delimiter: separatorOf(text), limits: LIMITS, lines });
  } catch (error) {
    if (!(error instanceof CsvLimitError)) throw error;
    if (error.code === 'INVALID_CSV') {
      throw new TaskFileError('FILE_UNREADABLE', `This file is not a correct CSV: a quotation mark is missing or out of place after line ${lines.at(-1) ?? 1}.`);
    }
    if (lines.length > LIMITS.maxRows) throw new TaskFileError('FILE_TOO_LONG', 'This file has more than 1,000 tasks. Split it and import the parts.');
    throw new TaskFileError('FILE_UNREADABLE', `This file can’t be read: it has a cell that is too long or more than ${TASK_FILE_MAX_COLUMNS} columns after line ${lines.at(-1) ?? 1}.`);
  }
  // ClickUp writes "null" in an empty cell. Anywhere else it is a word like any other.
  const clickUp = matrix.slice(0, 10).some((row) => CLICKUP_NAMES.every((name) => row.some((cell) => words(cell) === name)));
  const all = matrix.map((cells, at) => ({ line: lines[at]!, cells: clickUp ? cells.map((cell) => (cell.trim() === 'null' ? '' : cell)) : cells }))
    .filter((row) => row.cells.some((cell) => cell.trim()));
  if (all.length === 0) throw new TaskFileError('FILE_EMPTY', 'This file is empty.');

  // monday.com writes the name of the board and of the group above the header.
  const titles = new Set(COLUMN_NAMES.title);
  const found = all.slice(0, 10).findIndex((row) => row.cells.filter((cell) => cell.trim()).length > 1 && row.cells.some((cell) => titles.has(words(cell))));
  const headerAt = found < 0 ? 0 : found;
  const named = all[headerAt]!.cells.map((cell) => cell.trim());
  while (named.length > 0 && !named.at(-1)) named.pop();
  const ownExport = named.length === OWN_EXPORT_HEADERS.length && OWN_EXPORT_HEADERS.every((name, at) => named[at] === name);

  // Its header comes back for every group, each time below the name of the group.
  const isHeader = (row: { cells: string[] } | undefined) => Boolean(row) && named.length > 1 && named.every((name, at) => (row!.cells[at] ?? '').trim() === name);
  // Its subitems have a header too: "Subitems", then "Name".
  const isSubitemHeader = (row: { cells: string[] }) => words(row.cells[0] ?? '') === 'subitems' && words(row.cells[1] ?? '') === 'name';
  const body = all.slice(headerAt + 1);
  const rows = body
    .filter((row, at) => !isHeader(row) && !isSubitemHeader(row) && !(isHeader(body[at + 1]) && row.cells.filter((cell) => cell.trim()).length === 1))
    .map(({ line, cells }) => ({
      line,
      cut: cells.slice(named.length).some((cell) => cell.trim()),
      cells: named.map((_, at) => {
        const cell = cells[at] ?? '';
        // The apostrophe the export puts before what a spreadsheet would run (neutralizeCsvCell).
        return ownExport ? cell.replace(/^'(?=\s*[=+\-@\t\r])/, '') : cell;
      }),
    }));
  if (rows.length === 0) throw new TaskFileError('FILE_EMPTY', 'This file has no tasks below its header.');
  if (rows.length > TASK_FILE_MAX_ROWS) throw new TaskFileError('FILE_TOO_LONG', `This file has ${rows.length.toLocaleString('en-US')} tasks. One import takes up to 1,000: split it and import the parts.`);

  const guess = guessColumns(named);
  const keyNames = new Set(COLUMN_NAMES.key);
  return {
    headers: named, guess, ownExport, rows,
    otherKeys: named.flatMap((name, at) => (guess[at] !== 'key' && keyNames.has(words(name)) ? [at] : [])),
  };
}

const STATUS_NAMES: Record<TaskStatus, readonly string[]> = {
  backlog: ['backlog', 'icebox', 'someday', 'later', 'ideas', 'no status'],
  todo: ['todo', 'to do', 'open', 'new', 'not started', 'unstarted', 'planned', 'ready', 'next', 'up next', 'selected for development'],
  in_progress: ['in progress', 'doing', 'working on it', 'started', 'active', 'ongoing', 'wip', 'work in progress', 'in development'],
  in_review: ['in review', 'review', 'code review', 'ready for review', 'testing', 'in testing', 'qa', 'in qa'],
  done: ['done', 'complete', 'completed', 'closed', 'resolved', 'finished', 'shipped', 'released'],
  cancelled: ['cancelled', 'canceled', 'wont do', 'wont fix', 'abandoned', 'rejected', 'declined', 'duplicate'],
};
const PRIORITY_NAMES: Record<TaskPriority, readonly string[]> = {
  // A number is how ClickUp and Linear count: 1 is urgent.
  p0: ['p0', 'urgent', 'highest', 'critical', 'blocker', '1'],
  p1: ['p1', 'high', 'major', '2'],
  p2: ['p2', 'medium', 'normal', 'none', 'no priority', '3', '0'],
  p3: ['p3', 'low', 'lowest', 'minor', 'trivial', '4'],
};
const byName = <T extends string>(names: Record<T, readonly string[]>) =>
  new Map((Object.entries(names) as Array<[T, readonly string[]]>).flatMap(([to, from]) => from.map((name) => [name, to] as const)));
const STATUSES_BY_NAME = byName(STATUS_NAMES);
const PRIORITIES_BY_NAME = byName(PRIORITY_NAMES);

/** The status a word means, or null when only a person can say. */
export const matchStatus = (value: string): TaskStatus | null => STATUSES_BY_NAME.get(words(value)) ?? null;
export const matchPriority = (value: string): TaskPriority | null => PRIORITIES_BY_NAME.get(words(value)) ?? null;

export type DateOrder = 'dmy' | 'mdy';
const NUMERIC_DATE = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})(?=$|[\s,T])/;
const YEAR_FIRST = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=$|[\s,T])/;
const WEEKDAY = /^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i;
const DAY_THEN_MONTH = /^(\d{1,2})(?:st|nd|rd|th)?[\s/-]+([a-z]{3,9})\.?[\s,/-]+(\d{4}|\d{2})(?=$|[\s,])/i;
const MONTH_THEN_DAY = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?=$|[\s,])/i;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

const monthNamed = (name: string) => MONTHS.findIndex((month) => month === name.toLowerCase() || month.slice(0, 3) === name.toLowerCase()
  || (month === 'september' && name.toLowerCase() === 'sept')) + 1;

function day(year: string, month: number, date: number): string | null {
  const full = year.length === 2 ? 2000 + Number(year) : Number(year);
  if (full < 1900 || full > 2199) return null;
  const value = new Date(Date.UTC(full, month - 1, date));
  return value.getUTCMonth() === month - 1 && value.getUTCDate() === date ? value.toISOString().slice(0, 10) : null;
}

/** The calendar day a cell means (`YYYY-MM-DD`), or null. A time of day is left out. */
export function readDate(value: string, order: DateOrder): string | null {
  const text = value.trim().replace(WEEKDAY, '');
  // ClickUp writes milliseconds.
  if (/^\d{12,13}$/.test(text)) return new Date(Number(text)).toISOString().slice(0, 10);
  let match = YEAR_FIRST.exec(text);
  if (match) return day(match[1]!, Number(match[2]), Number(match[3]));
  match = NUMERIC_DATE.exec(text);
  if (match) {
    const [first, second, year] = [Number(match[1]), Number(match[3]), match[4]!];
    const [asDmy, asMdy] = [day(year, second, first), day(year, first, second)];
    // Dots are only ever written day first. A date that reads one way only is read that way.
    return order === 'dmy' || match[2] === '.' ? asDmy ?? asMdy : asMdy ?? asDmy;
  }
  match = DAY_THEN_MONTH.exec(text);
  if (match) return day(match[3]!, monthNamed(match[2]!), Number(match[1]));
  match = MONTH_THEN_DAY.exec(text);
  return match ? day(match[3]!, monthNamed(match[1]!), Number(match[2])) : null;
}

/**
 * Whether the day or the month comes first in these dates. One that reads only
 * one way settles it; otherwise `order` is null and `example` is a date that
 * could be read both ways.
 */
export function dateOrderOf(values: Iterable<string>): { order: DateOrder | null; example: string | null } {
  const settled = new Set<DateOrder>();
  let example: string | null = null;
  for (const value of values) {
    const text = value.trim().replace(WEEKDAY, '');
    const match = NUMERIC_DATE.exec(text);
    if (!match || match[2] === '.') continue;
    const [first, second] = [Number(match[1]), Number(match[3])];
    // No day or month in any order: readDate reads none either.
    if ([first, second].some((part) => part < 1 || part > 31)) continue;
    if (first > 12 && second <= 12) settled.add('dmy');
    else if (second > 12 && first <= 12) settled.add('mdy');
    else if (first !== second && first <= 12) example ??= text;
  }
  if (settled.size === 1) return { order: [...settled][0]!, example: null };
  return example ? { order: null, example } : { order: 'dmy', example: null };
}

/**
 * The names in one cell: "Ana, Bo", "Ana; Bo" or ClickUp's "[Ana,Bo]". Deft's own export parts them with a
 * semicolon only, so a comma there belongs to a name.
 */
export function namesIn(cell: string, ownExport = false): string[] {
  if (ownExport) return [...new Set(cell.split(';').map((name) => name.replace(/\s+/g, ' ').trim()).filter(Boolean))];
  const text = cell.trim().replace(/^\[([\s\S]*)\]$/, '$1');
  return [...new Set(text.split(/[,;\n]/).map((name) => name.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

/** Trello writes the colour after a label's name: "Bug (red)". */
export const withoutTrelloColour = (label: string) =>
  label.replace(/\s*\((?:green|yellow|orange|red|purple|blue|sky|lime|pink|black)(?:_(?:dark|light))?\)$/, '') || label;

/** Text of a file never becomes a mention: the token of one is parted by a character that takes no room. */
export const withoutMentionTokens = (text: string) => text.replace(/\[\[(?=deft:)/g, '[\u2060[');
