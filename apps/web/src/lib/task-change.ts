import { pausedRefusalMessage } from './paused-notice';
import { statusLabel } from './task-status-labels';

export type TaskChangeAnswer =
  | { ok: true; data: any }
  /** `error`: the server's own words. `unchanged`: the server holds these values already, as after a change whose answer was lost. */
  | { ok: false; status: number; code: string; reason: string; error?: string; unchanged?: boolean; /** The same person changed all of it later, and that was answered first. */ outdated?: boolean; /** What the changed fields hold now, when somebody else changed them (`FIELD_CHANGED`). */ current?: Record<string, unknown> };

const TRY_AGAIN = 'The server could not do it. Try again.';

function oneOf(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

/** Why the server did not change a task, for the person who asked: its own words, without the names it uses inside. */
export function taskRefusalText(status: number, body: unknown): string {
  const { error, code, current_status: from, requested_status: to, allowed_next_statuses: next, current } = (body ?? {}) as Record<string, unknown>;
  if (code === 'INVALID_TRANSITION' && typeof from === 'string' && typeof to === 'string' && Array.isArray(next)) {
    return `A task in ${statusLabel(from)} can't go straight to ${statusLabel(to)}. It can go to ${oneOf(next.map((id) => statusLabel(String(id))))}.`;
  }
  if (code === 'INVALID_STATUS_TRANSITION') return "At least one of these tasks can't go there from its status now. Nothing was changed.";
  if (code === 'DEPENDENCY_CYCLE') return 'These tasks would then wait for each other.';
  if (code === 'CONFLICT' && error === 'Dependency already exists') return 'These tasks are linked like this already.';
  if (code === 'FIELD_CHANGED') {
    const status = (current as { status?: unknown } | undefined)?.status;
    return typeof status === 'string' ? `It is “${statusLabel(status)}” now.` : 'Someone else changed it meanwhile.';
  }
  if (code === 'TASK_STALE') return 'Someone else changed this task meanwhile.';
  if (status === 404 && (code === 'NOT_FOUND' || code === 'TASK_NOT_FOUND')) return 'It may have been deleted, or you may no longer have access to it.';
  const paused = pausedRefusalMessage(body, status);
  if (paused) return paused;
  if (status >= 500 || typeof error !== 'string' || !error || error === 'Invalid input') return TRY_AGAIN;
  return /[.!?]$/.test(error) ? error : `${error}.`;
}

/** Whether a change that was not confirmed can be saved all the same: no answer came, or the server broke off. A pause refuses before anything is done. */
export const mayBeSaved = ({ status, code }: { status: number; code?: unknown }) => status === 0 || (status >= 500 && code !== 'PAUSED');

/** What is said when somebody else changed the same field: what it holds now, and that `wanted` was not saved. Null is no value. */
export const changedMeanwhileText = (name: string, now: string | null, wanted: string | null) =>
  `${name} was ${now === null ? 'cleared' : `changed to “${now}”`} meanwhile, so ${wanted === null ? 'it was not cleared' : `“${wanted}” was not saved`}.`;

/** Sends one change of a task. Never throws: without a connection it was not saved either, and says so. */
export async function sendTaskChange(request: () => Promise<Response>): Promise<TaskChangeAnswer> {
  let response: Response;
  try {
    response = await request();
    if (response.ok) return { ok: true, data: await response.json() };
  } catch {
    return { ok: false, status: 0, code: '', reason: 'Check your connection and try again.' };
  }
  const body = await response.json().catch(() => null) as { code?: unknown; error?: unknown; current?: unknown } | null;
  const code = typeof body?.code === 'string' ? body.code : '';
  return { ok: false, status: response.status, code, reason: taskRefusalText(response.status, body), ...(typeof body?.error === 'string' && { error: body.error }), ...(code === 'NO_CHANGE' && { unchanged: true }), ...(code === 'CHANGED_LATER' && { outdated: true }),
    ...(code === 'FIELD_CHANGED' && { current: (body?.current ?? {}) as Record<string, unknown> }) };
}
