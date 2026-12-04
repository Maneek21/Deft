// Requests for access to a document (Connected Docs B3). Stub: commit A of
// CONN-B3 carries only the exports the tests need.
import { sql, type SQL } from 'drizzle-orm';
import type { DocRole } from '@deft/db/documents';
import type { DocumentAccessRequestRole } from '@deft/db/documents';

export const MAX_PENDING_ACCESS_REQUESTS = 20;
export const ACCESS_REQUEST_DECLINE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const MAX_ACCESS_REQUEST_REVIEWERS = 10;

const notYet = () => new Error('not implemented');

/** Which people a step of accessRequestReviewers asks. */
export type ReviewerStep = 'named' | 'grants' | 'admins';

export function accessRequestReviewersQuery(_orgId: string, _documentId: string, _requesterId: string, _step: ReviewerStep): SQL {
  return sql`SELECT NULL::text AS user_id WHERE false`;
}

export async function requestDocumentAccess(_i: { orgId: string; userId: string; documentId: string; role: DocumentAccessRequestRole }): Promise<{ status: 'requested' }> {
  throw notYet();
}

export async function accessRequestReviewers(_orgId: string, _documentId: string, _requesterId: string): Promise<string[]> {
  throw notYet();
}

export async function grantAccessRequest(_i: { orgId: string; userId: string; documentId: string; requestId: string; role: DocRole }): Promise<{ status: 'granted' }> {
  throw notYet();
}

export async function declineAccessRequest(_i: { orgId: string; userId: string; documentId: string; requestId: string }): Promise<{ status: 'declined' }> {
  throw notYet();
}

export async function listAccessRequests(_orgId: string, _userId: string, _documentId: string): Promise<Array<{
  id: string; requester: { id: string; name: string } | null; role_requested: DocumentAccessRequestRole; created_at: Date;
}>> {
  throw notYet();
}
