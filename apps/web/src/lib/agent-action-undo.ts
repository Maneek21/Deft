// Undo of what Defty did, from its receipt (170), and the receipt the server
// sends with a finished action (apps/api lib/agent-action-receipts.ts).
//
// The same action can be on screen more than once (its chat, a thread, the
// bell, Notifications, Home), so one undo is one request wherever it was
// pressed, and every receipt of it says so at once. Document edits keep their
// own Undo, which can be partial (lib/agent-edit-undo.ts).
import { api } from '@/lib/api';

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
};

export type UndoResult = { ok: true } | { ok: false; message: string };

const running = new Map<string, Promise<UndoResult>>();
const undone = new Map<string, string>();
const watchers = new Set<() => void>();

/** When this tab undid the action, until the server's own receipt says it. */
export const undoneHere = (id: string): string | null => undone.get(id) ?? null;
export function watchUndone(changed: () => void): () => void {
  watchers.add(changed);
  return () => { watchers.delete(changed); };
}

async function request(id: string): Promise<UndoResult> {
  let response: Response;
  try {
    response = await api.post(`/api/agent/actions/${encodeURIComponent(id)}/undo`, {});
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
  if (response.ok) {
    undone.set(id, new Date().toISOString());
    for (const changed of watchers) changed();
    return { ok: true };
  }
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  if (response.status === 404) return { ok: false, message: 'You can no longer undo this.' };
  return { ok: false, message: typeof body?.error === 'string' && body.error.trim() ? body.error : 'Could not undo this. Try again.' };
}

/** Undoes the action. A second press while the first runs gets the first one's answer. */
export function undoAgentAction(id: string): Promise<UndoResult> {
  const first = running.get(id);
  if (first) return first;
  const run = request(id).finally(() => { running.delete(id); });
  running.set(id, run);
  return run;
}
