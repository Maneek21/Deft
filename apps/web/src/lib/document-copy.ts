import type { MenuSelectOption } from '@/components/controls/menu-select';

export const SUGGESTED_EDIT = 'Suggested edit';
export const SUGGESTED_CHANGES = 'Suggested changes';
export const ACCEPT_ALL = 'Accept all';
export const CHOOSE_A_CHANGE = 'Choose a change to accept';
export const REJECT = 'Reject';
export const REVIEW_IN_DOCUMENT = 'Review in document';
export const REVIEW_CHANGES = 'Review changes';
export const CHANGE_NEW = 'New';
export const CHANGE_REMOVED = 'Removed';
export const CHANGED_SINCE = 'Changed since the suggestion';
export const CHANGED_SINCE_LONG = 'Changed since the suggestion. Accepting replaces that change.';
export const WAITING_FOR_REVIEW = 'Waiting for review';
export const SUGGESTION_ACCEPTED = 'Suggested edit accepted';
export const SUGGESTION_ACCEPTED_IN_PART = 'Part of it accepted';
/** For somebody who is not told how much of it was. */
export const SUGGESTION_REVIEWED = 'Suggested edit reviewed';
export const SUGGESTION_REJECTED = 'Suggested edit rejected';
export const SUGGESTION_EXPIRED = 'Suggested edit expired before review.';
export const acceptedSome = (n: number, m: number) => `Accepted ${n} of ${m} changes`;

/** The review's one primary button, including its disabled hint. */
export function acceptLabel(selected: number, total: number): string {
  if (selected === total) return ACCEPT_ALL;
  if (selected === 0) return CHOOSE_A_CHANGE;
  return `Accept ${selected} of ${total}`;
}

export const changesCount = (n: number) => `${n} change${n === 1 ? '' : 's'}`;
export type Role = 'full' | 'edit' | 'comment' | 'view';
export const ROLE_LABEL: Record<Role, string> = { full: 'Full access', edit: 'Can edit', comment: 'Can comment', view: 'Can view' };
export const roleInSentence = (role: Role) => ROLE_LABEL[role].toLowerCase();
/** The roles a share gives: at most Can edit, never Full access. */
export type ShareRole = 'view' | 'comment' | 'edit';
/** What each role lets someone do, under its label in every role menu. */
export const ROLE_DESCRIPTION: Record<Role, string> = {
  view: 'Can open and read.',
  comment: 'Can read and comment, but not change the text.',
  edit: 'Can change the text and share it.',
  full: 'Can edit and share, and manage the drive\'s members and settings.',
};
/** The Share dialog's and the posting prompt's role menu: Can view, Can comment, Can edit. Never Full access. */
export const SHARE_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<ShareRole>> = (['view', 'comment', 'edit'] as const)
  .map((value) => ({ value, label: ROLE_LABEL[value], description: ROLE_DESCRIPTION[value] }));
export const REMOVE_ACCESS = 'Remove access';
export const REMOVE_FROM_DRIVE = 'Remove from drive';
export const MY_DRIVE = 'My drive';
export const ALL_DRIVES = 'All drives';
export const DRIVES = 'Drives';
export type AgentEditMode = 'direct' | 'suggest' | 'suggest_when_open';
export const AGENT_EDIT_MODE_LABEL: Record<AgentEditMode, string> = {
  suggest_when_open: 'Suggest when someone else is in the document',
  suggest: 'Always suggest first',
  direct: 'Apply straight in',
};
export const AGENT_EDIT_MODE_DESCRIPTION: Record<AgentEditMode, string> = {
  suggest_when_open: 'The edit goes straight in, unless someone else has the document open. Then it waits for your review.',
  suggest: 'You review every agent edit before it changes the document.',
  direct: 'Edits land at once, highlighted, with one-click undo.',
};
