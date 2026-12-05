export type InboxTab = 'needs_you' | 'updates' | 'activity';

/**
 * The Inbox tab for `?lane=` / `?tab=`. Approvals and captures live in Needs
 * you, so older links (`/approvals`, `/inbox?tab=approvals&action=<id>`) open there.
 */
export function inboxTabFromQuery({ lane, tab }: { lane: string | null; tab: string | null }): InboxTab {
  const value = lane ?? tab;
  if (value === 'updates' || value === 'activity') return value;
  return 'needs_you';
}

/**
 * Where an `?action=<id>` link stands: `found` once the approval is listed,
 * `missing` once every page has loaded without it (closed or not yours),
 * `pending` while loading or while more pages remain, `none` with no link.
 */
export function deepLinkedApprovalState(input: {
  actionId: string | null;
  approvalIds: readonly string[];
  loading: boolean;
  hasMore: boolean;
}): 'none' | 'pending' | 'found' | 'missing' {
  if (!input.actionId) return 'none';
  if (input.approvalIds.includes(input.actionId)) return 'found';
  if (input.loading || input.hasMore) return 'pending';
  return 'missing';
}
