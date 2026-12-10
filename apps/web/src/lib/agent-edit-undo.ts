// Undo on an agent's document edit, from the reply that reports it (spec 5.7:
// "Defty's reply has one-click undo"; plan Task M9, carry-forward 4).
//
// A reply carries each edit that went straight in as a structured reference,
// never as something to read out of its text:
// - `metadata.document_edits`: [{ action_id, document_id, landing: 'direct' }],
//   on Defty's reply, a failed run's reply and the audience-changed reply
//   (apps/api/src/lib/agent-document-write-tools.ts directDocumentEditRefs).
//   It is run detail, so only the action's audience receives it;
// - a tool result in `agent_blocks` whose content is the edit's JSON result,
//   { document_id, landing: 'direct', undo: { action_id } }.
// Undo is M4's POST /api/documents/agent-edits/:actionId/undo, which needs
// edit on the document and answers { restored_block_ids, conflicted_block_ids }.

export type DocumentEditUndoRef = { actionId: string; documentId: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const idOf = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null);

function refOf(value: unknown): DocumentEditUndoRef | null {
  if (!isRecord(value) || value.landing !== 'direct') return null;
  const actionId = idOf(value.action_id) ?? (isRecord(value.undo) ? idOf(value.undo.action_id) : null);
  const documentId = idOf(value.document_id);
  return actionId && documentId ? { actionId, documentId } : null;
}

/** The edits a reply can undo, from its structured references only, each once. */
export function documentEditUndoRefs(metadata: { document_edits?: unknown; agent_blocks?: unknown } | null | undefined): DocumentEditUndoRef[] {
  const found = new Map<string, DocumentEditUndoRef>();
  const add = (ref: DocumentEditUndoRef | null) => { if (ref && !found.has(ref.actionId)) found.set(ref.actionId, ref); };
  const edits = metadata?.document_edits;
  if (Array.isArray(edits)) {
    for (const entry of edits) add(refOf(entry));
  }
  const blocks = metadata?.agent_blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (!isRecord(block) || block.type !== 'tool_result' || block.is_error === true || typeof block.content !== 'string') continue;
      let result: unknown;
      try { result = JSON.parse(block.content); } catch { continue; }
      // A tool result keeps its undo id under `undo` (never a top-level action_id).
      if (isRecord(result) && isRecord(result.undo)) add(refOf({ landing: result.landing, document_id: result.document_id, undo: result.undo }));
    }
  }
  return [...found.values()];
}

export type UndoOutcome = { ok: boolean; message: string };

const plural = (count: number) => (count === 1 ? '1 block' : `${count} blocks`);

/** Undoes the edit and says what happened, never throwing. */
export async function undoDocumentEdit(client: { post: (path: string, body?: unknown) => Promise<Response> }, actionId: string): Promise<UndoOutcome> {
  let res: Response;
  try {
    res = await client.post(`/api/documents/agent-edits/${encodeURIComponent(actionId)}/undo`);
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
  const body = await res.json().catch(() => null) as { restored_block_ids?: unknown; conflicted_block_ids?: unknown; error?: unknown } | null;
  if (res.ok) {
    const restoredIds = body?.restored_block_ids;
    const conflictedIds = body?.conflicted_block_ids;
    const restored = Array.isArray(restoredIds) ? restoredIds.length : 0;
    const conflicted = Array.isArray(conflictedIds) ? conflictedIds.length : 0;
    if (restored === 0 && conflicted === 0) return { ok: true, message: 'Already undone.' };
    if (restored === 0) return { ok: false, message: `Not undone: someone has changed those ${plural(conflicted)} since.` };
    return { ok: true, message: conflicted === 0 ? 'Undone.' : `Undone, except ${plural(conflicted)} someone has changed since.` };
  }
  if (res.status === 404) return { ok: false, message: 'This edit can\'t be undone: the document isn\'t available to you.' };
  if (res.status === 403) {
    // G2: a guest with edit is refused too, and told why rather than to ask for edit access.
    const guest = typeof body?.error === 'string' && body.error.startsWith('Guests');
    return { ok: false, message: guest ? 'Guests can\'t undo an edit: they see only the current document.' : 'You need edit access to undo this edit.' };
  }
  if (res.status === 503) return { ok: false, message: 'Busy, try again in a moment.' };
  return { ok: false, message: typeof body?.error === 'string' && body.error.trim() ? body.error : 'Could not undo the edit.' };
}
