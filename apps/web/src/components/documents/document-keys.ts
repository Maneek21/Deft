// SWR keys for the document page (plan Task F12). Everything here depends on
// who is asking, so every key carries the signed-in session's cache scope
// (lib/session-cache.ts: workspace, user, session and sign-in epoch): someone
// else signed in to the same tab reads under other keys and never sees what
// was cached for the person before (rule C4). No scope, no key: nothing is
// fetched while nobody is signed in.

import { api } from '@/lib/api';
import { HttpError } from '@/lib/drive-actions';
import { sessionSWRKey, sessionSWRPath } from '@/lib/session-cache';

export type SessionScope = string | null | undefined;

const enc = encodeURIComponent;
const scoped = (scope: SessionScope, path: string) => sessionSWRKey(scope ?? null, path);

export const documentKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}`);
/** The document with its stored JSON, for the read-only copy while live editing can't be used. */
export const documentContentKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}?content=1`);
/** The spreadsheet snapshot + evaluated values (for read-only view and History comparison). */
export const documentSheetKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/sheet`);
export const documentSharesKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/shares`);
export const documentVersionKey = (scope: SessionScope, documentId: string, versionId: string) =>
  scoped(scope, `/api/documents/${enc(documentId)}/versions/${enc(versionId)}`);
export const membersKey = (scope: SessionScope) => scoped(scope, '/api/members');
/** B3's pending requests for access (edit and up: the Share dialog). */
export const documentAccessRequestsKey = (scope: SessionScope, documentId: string) =>
  scoped(scope, `/api/documents/${enc(documentId)}/access-requests`);
/** S1's comment threads (open and resolved), for anyone who can view the document. */
export const documentCommentsKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/comments`);
/** An agent's pending comment for its approval card (6b final review I1): answered only to the person who asked. */
export const agentCommentPreviewKey = (scope: SessionScope, actionId: string) => scoped(scope, `/api/agent/actions/${enc(actionId)}/comment-preview`);
/** S3's "mentioned in": the places the viewer can see that mention the document. */
export const documentMentionedInKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/mentioned-in`);
/** The Knowledge pages made from the document that the viewer can open (170's green dot by the title). */
export const documentKnowledgeKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/knowledge`);
/** S5's who wrote each block, as ids (edit and up, never a guest: callers pass null for anyone else). */
export const documentAuthorsKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/authors`);
/** S5's changes between two versions (`to` a version id or `current`), each credited. */
export const documentCompareKey = (scope: SessionScope, documentId: string, from: string, to: string, agentsOnly: boolean) =>
  scoped(scope, `/api/documents/${enc(documentId)}/compare?from=${enc(from)}&to=${enc(to)}${agentsOnly ? '&agents_only=1' : ''}`);
/** M6's suggestion list: the viewer's own pending suggestions, and how many wait for whom (M9). */
export const documentSuggestionsKey = (scope: SessionScope, documentId: string) => scoped(scope, `/api/documents/${enc(documentId)}/suggestions`);
/** One suggestion's review, for its asker only (M9). */
export const documentSuggestionKey = (scope: SessionScope, documentId: string, suggestionId: string) =>
  scoped(scope, `/api/documents/${enc(documentId)}/suggestions/${enc(suggestionId)}`);
/** The viewer's own document settings: agent_edit_mode (M5; M9's setting). */
export const documentSettingsKey = (scope: SessionScope) => scoped(scope, '/api/document-settings');
/** The templates a new document can start from (M1; M9's gallery). */
export const documentTemplatesKey = (scope: SessionScope) => scoped(scope, '/api/document-templates');
/** Server-authoritative Drive capabilities (import/export and spreadsheets). */
export const documentCapabilitiesKey = (scope: SessionScope) => scoped(scope, '/api/documents/capabilities');
export const spacesKey = (scope: SessionScope) => scoped(scope, '/api/spaces');
export const drivesListKey = (scope: SessionScope) => scoped(scope, '/api/drives');
export const driveTreeListKey = (scope: SessionScope, driveId: string) => scoped(scope, `/api/drives/${enc(driveId)}/tree`);
export const docFolderContentsKey = (scope: SessionScope, folderId: string) =>
  scoped(scope, `/api/doc-folders/${enc(folderId)}/contents`);
/** Owners and admins only: the private drives with no manager (U11's Settings → Drives). Callers pass null for anyone else. */
export const withoutManagerKey = (scope: SessionScope) => scoped(scope, '/api/drives/without-manager');

/** useSWRInfinite's key function for the version list: newest first, each page after the last one's `next_before`. */
export function documentVersionPages(scope: SessionScope, documentId: string) {
  return (index: number, previous: { next_before: string | null } | null) => {
    if (index > 0 && !previous?.next_before) return null;
    const before = index === 0 ? '' : `?before=${enc(previous!.next_before!)}`;
    return scoped(scope, `/api/documents/${enc(documentId)}/versions${before}`);
  };
}

/** The fetcher for a scoped key: GET of the path it names. A refusal throws HttpError with its status and code. */
export async function fetchScopedJson<T>(key: string): Promise<T> {
  const res = await api.get(sessionSWRPath(key));
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    const message = typeof body?.error === 'string' && body.error.trim() ? body.error : `Request failed (${res.status})`;
    const code = typeof body?.code === 'string' ? body.code : null;
    throw new HttpError(res.status, message, code);
  }
  return res.json() as Promise<T>;
}

/** A refusal's message and code, or a plain message for a transport failure. */
export type Refusal = { status: number | null; code: string | null; message: string };

/** Sends a write and answers its body, or the refusal with its code. Never throws. */
export async function sendWrite<T = unknown>(request: () => Promise<Response>, fallback: string): Promise<{ ok: true; body: T } | { ok: false; refusal: Refusal }> {
  try {
    const res = await request();
    const body = await res.json().catch(() => null) as (T & { error?: unknown; code?: unknown }) | null;
    if (res.ok) return { ok: true, body: (body ?? {}) as T };
    const message = typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
    return { ok: false, refusal: { status: res.status, code: typeof body?.code === 'string' ? body.code : null, message } };
  } catch {
    return { ok: false, refusal: { status: null, code: null, message: 'Could not reach the server. Check your connection and try again.' } };
  }
}
