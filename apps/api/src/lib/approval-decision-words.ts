/** What a person or their connected app is told about a request that is already decided, runs or has expired. */
export function alreadyApprovedMessage(approvedBy: string | null | undefined, readerId: string, forDismissal = false): string {
  const said = approvedBy && approvedBy !== readerId ? 'Someone else has already approved this' : 'This request is already approved';
  return forDismissal ? `${said}, so it cannot be dismissed.` : `${said}.`;
}
export const ALREADY_DISMISSED_MESSAGE = 'This request was already dismissed.';
export const ALREADY_RUNNING_MESSAGE = 'This request is already running.';
export const EXPIRED_APPROVAL_MESSAGE = 'This request has expired.';
export const NOT_WAITING_APPROVAL_MESSAGE = 'This request is no longer waiting for approval.';
export const SUPERSEDED_APPROVAL_MESSAGE = 'This request has already ended.';
export const REQUEST_CHANGED_MESSAGE = 'This request changed at the same moment. Try again.';
