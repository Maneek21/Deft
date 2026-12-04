// Requests for access to a document (Connected Docs B3): the calls Request
// access, Grant and Decline make (apps/api/src/routes/document-access-requests.ts),
// and how an Inbox row reads a request. A requester the reader's members list
// doesn't hold is "A collaborator" (rule C4), whatever the stored title says.
import type { api as ApiClient } from './api';
import type { AttentionItem } from '@/hooks/use-attention';
import type { MenuSelectOption } from '@/components/controls/menu-select';
import { collaboratorName } from './collab-people';
import { SHARE_ROLE_OPTIONS } from './document-copy';

type Api = typeof ApiClient;

export type AccessRequestRole = 'view' | 'edit';
export type AccessRequestOutcome = { ok: true } | { ok: false; code: string | null; message: string };

/** Asked for and granted: Can view and Can edit, never Can comment or Full access. */
export const ACCESS_REQUEST_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<AccessRequestRole>> = SHARE_ROLE_OPTIONS
  .flatMap((option) => option.value === 'view' || option.value === 'edit' ? [{ ...option, value: option.value }] : []);

const FAILED = 'That didn’t go through. Try again.';
const MESSAGES: Record<string, string> = {
  ALREADY_DECIDED: 'Someone already answered this request.',
  ALREADY_HAS_ACCESS: 'You can already open this document.',
  TOO_MANY_PENDING: 'You have too many requests waiting. Wait for an answer first.',
  CANNOT_HOLD_ACCESS: 'You can’t be given access to documents here.',
  REQUESTER_GONE: 'They can no longer be given access, so the request was closed.',
};

const documentPath = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/access-requests`;

/** A call's outcome: ok on a 2xx; otherwise its code, if it gave one, and a message for the person. */
async function outcomeOf(send: () => Promise<Response>): Promise<AccessRequestOutcome> {
  let response: Response;
  try {
    response = await send();
  } catch {
    return { ok: false, code: null, message: FAILED };
  }
  if (response.ok) return { ok: true };
  const body = await response.json().catch(() => null) as { code?: unknown; error?: unknown } | null;
  const code = typeof body?.code === 'string' ? body.code : null;
  const message = (code ? MESSAGES[code] : undefined) ?? (typeof body?.error === 'string' && body.error ? body.error : FAILED);
  return { ok: false, code, message };
}

/** Request access to the document at `role`. */
export function sendAccessRequest(api: Pick<Api, 'post'>, documentId: string, role: AccessRequestRole): Promise<AccessRequestOutcome> {
  return outcomeOf(() => api.post(documentPath(documentId), { role }));
}

/** Grant a request at `decision.grant`, or decline it. */
export function decideAccessRequest(api: Pick<Api, 'post'>, documentId: string, requestId: string,
  decision: { grant: AccessRequestRole } | 'decline'): Promise<AccessRequestOutcome> {
  const path = `${documentPath(documentId)}/${encodeURIComponent(requestId)}`;
  return outcomeOf(() => decision === 'decline' ? api.post(`${path}/decline`) : api.post(`${path}/grant`, { role: decision.grant }));
}

/** The role a request asked for, as the menus know it: Can edit, else Can view. */
export function requestedRole(metadata: Record<string, unknown> | null | undefined): AccessRequestRole {
  return metadata?.role_requested === 'edit' ? 'edit' : 'view';
}

/**
 * An Inbox row for a request, composed for this reader: "<name> asked to open
 * <title>" with " (guest)" after a guest's name, and "Wants to view" or "Wants
 * to edit". `names` is the reader's members list (the people rule): anyone it
 * doesn't hold is "A collaborator", with nothing after.
 */
export function accessRequestRow(item: Pick<AttentionItem, 'title' | 'metadata'>, names: ReadonlyMap<string, string>): { title: string; body: string } {
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  const requesterId = metadata.requester_user_id;
  const seen = typeof requesterId === 'string' && names.has(requesterId);
  const who = seen ? `${collaboratorName(names, requesterId)}${metadata.requester_is_guest === true ? ' (guest)' : ''}` : collaboratorName(names, null);
  const stored = typeof metadata.document_title === 'string' ? metadata.document_title.trim() : '';
  return {
    title: `${who} asked to open ${stored || 'Untitled'}`,
    body: requestedRole(metadata) === 'edit' ? 'Wants to edit' : 'Wants to view',
  };
}
