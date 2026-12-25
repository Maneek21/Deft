import { onProjectChange } from './project-changes';
import { getActiveSessionCacheScope } from './session-cache';
import { onSessionEnd } from './session-local-data';

// The last boards of the person signed in, so that Tasks opens with what it showed and reads again behind it. Only in
// this page's memory, never in the browser's storage. It belongs to one session scope (person and workspace): every end
// or change of a session empties it, and under another scope there is nothing to read.

export const KEPT_BOARDS_MAX = 5;
/** My Tasks has no project of its own, and neither has the list of another person. */
export const MY_TASKS_BOARD = 'my';
const PERSON = 'person:';
export const personBoard = (personId: string) => `${PERSON}${personId}`;

type Memory = { scope: string; projects: unknown[]; boards: Map<string, unknown[]> };
let memory: Memory | null = null;
let generation = 0;
const forgotten = new Set<() => void>();
onSessionEnd(() => { memory = null; });
// Archived or deleted here, also while no Tasks page is open: the next one does not begin with it.
onProjectChange(({ id, action }) => {
  if (!memory || action === 'updated') return;
  memory.projects = memory.projects.filter((project) => (project as { id: string }).id !== id);
  for (const board of memory.boards.keys()) if (board === id || board === MY_TASKS_BOARD || board.startsWith(PERSON)) memory.boards.delete(board);
});

/** Taken when a read begins: what was read before everything was forgotten is not kept afterwards. */
export const boardsGeneration = () => generation;

/** What this person may see has changed: nothing read before counts any more, and an open Tasks page reads again. */
export function forgetBoards(): void {
  generation += 1;
  memory = null;
  for (const listener of forgotten) listener();
}

export function onBoardsForgotten(listener: () => void): () => void {
  forgotten.add(listener);
  return () => { forgotten.delete(listener); };
}

function memoryOf(scope: string | null): Memory | null {
  if (memory && memory.scope !== getActiveSessionCacheScope()) memory = null;
  return scope !== null && memory?.scope === scope ? memory : null;
}

function writable(scope: string | null): Memory | null {
  if (scope === null || scope !== getActiveSessionCacheScope()) return null;
  return memoryOf(scope) ?? (memory = { scope, projects: [], boards: new Map() });
}

export function keptProjects<P>(scope: string | null): P[] {
  return (memoryOf(scope)?.projects ?? []) as P[];
}

/** The projects this person has now. The board of one that is not among them any more is dropped. */
export function keepProjects(scope: string | null, projects: ReadonlyArray<{ id: string }>, readIn = generation): void {
  const kept = readIn === generation ? writable(scope) : null;
  if (!kept) return;
  kept.projects = [...projects];
  const ids = new Set([MY_TASKS_BOARD, ...projects.map((project) => project.id)]);
  for (const board of kept.boards.keys()) if (!ids.has(board)) kept.boards.delete(board);
}

export function keptBoard<T>(scope: string | null, board: string): T[] | null {
  return (memoryOf(scope)?.boards.get(board) as T[] | undefined) ?? null;
}

/** Keeps the tasks of `board`, and of the boards kept before it the last ones. */
export function keepBoard(scope: string | null, board: string, tasks: unknown[], readIn = generation): void {
  const boards = readIn === generation ? writable(scope)?.boards : undefined;
  if (!boards) return;
  boards.delete(board);
  boards.set(board, tasks);
  while (boards.size > KEPT_BOARDS_MAX) boards.delete(boards.keys().next().value!);
}

export function forgetBoard(scope: string | null, board: string): void {
  memoryOf(scope)?.boards.delete(board);
}
