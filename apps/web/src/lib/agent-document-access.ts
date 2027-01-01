/**
 * An agent's access to workspace documents (VID-Q5; the API's
 * lib/agent-document-access.ts). Two opt-in choices on agent create and on
 * the agent's Developer page: "Can read workspace documents"
 * (`read:workspace`) and "Can edit workspace documents" (`write:workspace`,
 * which implies read). Both start off; the API's default is no access.
 */
export type DocumentAccess = { read: boolean; write: boolean };

export const NO_DOCUMENT_ACCESS: DocumentAccess = { read: false, write: false };
export const DOCUMENT_COMMENT_NOTE = 'When read access is off, comments that mention the agent arrive without the document title or quoted passage.';

export const DOCUMENT_ACCESS_LABELS = {
  read: 'Can read workspace documents',
  write: 'Can edit workspace documents',
} as const;

/** Its own box beside the two for documents: the right to change records in apps (`write:modules`). Off at first. */
export const CHANGE_RECORDS_LABEL = 'Can change records in apps';
export const CHANGE_RECORDS_NOTE = 'Only in apps that are set to Read and write for agents. Its trust level decides what waits for approval.';
export const CHANGE_RECORDS_SCOPE = 'write:modules';

/** The three boxes of the Developer page, named as the server names them. */
export type AccessBoxes = DocumentAccess & { change_app_records: boolean };

/**
 * Of the boxes that the person has touched, those that differ from what is saved: only these are sent, so that saving
 * one never puts back or takes away what somebody else changed meanwhile.
 */
export function changedBoxes(touched: Partial<AccessBoxes>, saved: AccessBoxes): Partial<AccessBoxes> {
  return Object.fromEntries(Object.entries(touched).filter(([box, checked]) => checked !== saved[box as keyof AccessBoxes]));
}

/** The choice after one box changes: ticking edit ticks read; unticking read unticks edit. */
export function toggleDocumentAccess(access: DocumentAccess, box: keyof DocumentAccess, checked: boolean): DocumentAccess {
  if (box === 'write') return { read: checked || access.read, write: checked };
  return { read: checked, write: checked && access.write };
}

/** The access a token's scopes give, each scope as the tools check it (e.g. the scopes a new token came back with). */
export function documentAccessFromScopes(scopes: readonly string[]): DocumentAccess {
  return { read: scopes.includes('read:workspace'), write: scopes.includes('write:workspace') };
}

/** The `mcp_resource_scopes` a choice sends: none, read, or read and write. */
export function documentAccessScopes(access: DocumentAccess): Array<'read:workspace' | 'write:workspace'> {
  const read = access.read || access.write;
  return [...(read ? ['read:workspace' as const] : []), ...(access.write ? ['write:workspace' as const] : [])];
}
