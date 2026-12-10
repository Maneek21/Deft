// Tells the askers of agent edit suggestions that expired (Connected
// Documents A5; lib/document-suggestions.ts). The daily expiry queues this job
// in the transaction that closes a workspace's expired actions, keyed by the
// first of them (`document-suggestion-expired-notice:<orgId>:<actionId>`), so
// it runs only for an expiry that committed, and always for one that did. Its
// data is references only. Each notice has its own dedupe key, so a run that
// is retried or delivered again tells nobody twice.
import { tellAskersSuggestionsExpired, type ExpiredSuggestionNotice } from '../../lib/document-suggestions.js';
import type { JobData } from '../types.js';

/** The most notices one job carries: the expiry closes at most 500 actions per transaction. */
const MAX_NOTICES = 500;

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255;

/** The job's data, checked: null when it isn't this job's. A malformed notice is left out. */
export function expiredNoticeJobData(data: unknown): { orgId: string; notices: ExpiredSuggestionNotice[] } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { orgId, notices } = data as Record<string, unknown>;
  if (!isId(orgId) || !Array.isArray(notices)) return null;
  const checked = notices.flatMap((notice): ExpiredSuggestionNotice[] => {
    if (!notice || typeof notice !== 'object') return [];
    const { actionId, suggestionId, documentId, askerId, byDefty } = notice as Record<string, unknown>;
    if (!isId(actionId) || !isId(documentId) || !isId(askerId) || typeof byDefty !== 'boolean') return [];
    if (suggestionId !== null && !isId(suggestionId)) return [];
    return [{ actionId, suggestionId, documentId, askerId, byDefty }];
  });
  return { orgId, notices: checked.slice(0, MAX_NOTICES) };
}

export async function handleDocumentSuggestionExpiredNotice(job: JobData): Promise<void> {
  const data = expiredNoticeJobData(job.data);
  if (!data) return;
  // The queue row's own workspace, when known, must be the notices'.
  if (job.orgId && job.orgId !== data.orgId) return;
  await tellAskersSuggestionsExpired(data.orgId, data.notices);
}
