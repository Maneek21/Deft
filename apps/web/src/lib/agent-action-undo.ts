// Undo of what Defty did, from its receipt (170), and the receipt the server
// sends with a finished action (apps/api lib/agent-action-receipts.ts).
//
// The same action can be on screen more than once (its chat, a thread, the
// bell, Notifications, Home), so one undo is one request wherever it was
// pressed, and every receipt of it says so at once. Document edits keep their
// own Undo, which can be partial (lib/agent-edit-undo.ts).
import { api } from '@/lib/api';
import { readActionNow } from '@/lib/approval-decision';
import { getActiveSessionCacheScope } from '@/lib/session-cache';

export type AgentActionReceipt = {
  approved_by_name: string | null;
  ran_without_approval: boolean;
  executed_at: string | null;
  undone_at: string | null;
  undone_by_name: string | null;
  can_undo: boolean;
  undo_until: string | null;
  /** The agent the task went to. Absent from a server that does not say. */
  handed_to_name?: string | null;
  /** A proposal that was dismissed, by whom and when: nothing was done. Absent from a server that does not say. */
  dismissed_by_name?: string | null;
  dismissed_at?: string | null;
};

export type UndoResult = { ok: true } | { ok: false; message: string };

/** `mine`: pressed here. Else somebody was first, and `by` is who, when this person may be told. */
export type UndoneHere = { at: string; mine: boolean; by: string | null };

const running = new Map<string, Promise<UndoResult>>();
const watchers = new Set<() => void>();
// Tied to who is signed in where: the next person in this tab reads nothing of it.
let known: { scope: string | null; undone: Map<string, UndoneHere>; refused: Set<string> } = { scope: null, undone: new Map(), refused: new Set() };
function here() {
  const scope = getActiveSessionCacheScope();
  if (known.scope !== scope) known = { scope, undone: new Map(), refused: new Set() };
  return known;
}
const tell = () => { for (const changed of watchers) changed(); };

/** What this tab knows of an undo, until the server's own receipt says it. */
export const undoneHere = (id: string): UndoneHere | null => here().undone.get(id) ?? null;
/** The server said it can no longer be undone. */
export const cannotUndo = (id: string): boolean => here().refused.has(id);
export function watchUndone(changed: () => void): () => void {
  watchers.add(changed);
  return () => { watchers.delete(changed); };
}

async function request(id: string): Promise<UndoResult> {
  const scope = getActiveSessionCacheScope();
  const left = () => scope !== getActiveSessionCacheScope();
  const LEFT: UndoResult = { ok: false, message: 'Someone else is signed in now.' };
  const refuse = (message: string): UndoResult => { here().refused.add(id); tell(); return { ok: false, message }; };
  let response: Response | null = null;
  // A request that broke off may have arrived all the same.
  try { response = await api.post(`/api/agent/actions/${encodeURIComponent(id)}/undo`, {}); } catch { /* read again below */ }
  const body = response && !response.ok ? await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null : null;
  if (left()) return LEFT;
  if (response?.ok) {
    here().undone.set(id, { at: new Date().toISOString(), mine: true, by: null });
    tell();
    return { ok: true };
  }
  if (response?.status === 404) return refuse('You can no longer undo this.');
  const said = typeof body?.error === 'string' && body.error.trim() ? body.error : null;
  // Nothing is left to undo, so Undo goes at once; when somebody was first, the action says who it was and when.
  const over = body?.code === 'ALREADY_UNDONE' ? refuse('Already undone.') : body?.code === 'UNDO_UNSUPPORTED' ? refuse(said ?? 'This action cannot be undone.') : null;
  if (!over && response && response.status !== 409 && said) return { ok: false, message: said };

  // Refused as things stand, or nobody knows what came of it: the action itself says.
  const now = await readActionNow(id);
  if (left()) return LEFT;
  if (now === 'gone') return refuse('You can no longer undo this.');
  const at = now?.receipt?.undone_at ?? now?.undone_at;
  if (at) {
    here().undone.set(id, { at, mine: false, by: now?.receipt?.undone_by_name ?? null });
    tell();
    return response ? { ok: false, message: 'Already undone.' } : { ok: true };
  }
  if (over) return over;
  const message = said ?? (response ? 'Could not undo this. Try again.' : 'Could not reach the server. Check your connection and try again.');
  return now?.receipt && !now.receipt.can_undo ? refuse(message) : { ok: false, message };
}

/** Undoes the action. A second press while the first runs gets the first one's answer. */
export function undoAgentAction(id: string): Promise<UndoResult> {
  const key = `${getActiveSessionCacheScope()} ${id}`;
  const first = running.get(key);
  if (first) return first;
  const run = request(id).finally(() => { running.delete(key); });
  running.set(key, run);
  return run;
}
