// The one place the web turns a server response about an approval into what
// its card reads: Notifications, the bell, the chat, a thread and Home all use
// `actionFromApproval`, so a card never loses a fact the server sent
// (apps/api lib/approval-review-facts.ts).
import type { AgentAction } from '@/components/agent-action-card';

/** `card`: decided on the card. `open`: read in full first. `confirm`: read in full, then confirmed. */
export type ApprovalReviewLevel = 'card' | 'open' | 'confirm';

/** Where the action posts, sends or creates. `name` is null when the server cannot tell this person. */
export type ApprovalTarget = (
  | { kind: 'space'; id: string; name: string | null; direct?: boolean }
  /** `starts_with`: the first words of the thread, when this person can read it. */
  | { kind: 'thread'; id: string; name: string | null; room_name?: string | null; direct?: boolean; starts_with?: string }
  /** `record`: the title of the app record that is changed or archived there. */
  | { kind: 'person' | 'project' | 'place'; id: string; name: string | null; record?: string }
) & {
  /** A guest of the workspace will read what it posts there. */
  guests?: boolean;
};

/** A field of an app as the app calls it, with those of its choices that a change to a record holds. */
export type RecordFieldWords = { label: string; type: string; options?: Array<{ value: string; label: string }> };
/** What the ids in a change to an app record are called for this person (null: not told), the values it changes, and the app's words for its fields. */
export type RecordFacts = { names: Record<string, string | null>; before?: Record<string, unknown>; fields?: Record<string, RecordFieldWords> };

export type ApprovalFacts = {
  review_level: ApprovalReviewLevel;
  connected_tool: boolean;
  /** The text is a draft kept for the person who asked; only its size is here. */
  content_withheld: boolean;
  /** This person may not see what the action holds. */
  content_redacted: boolean;
  /** Who asked for it, when this person may be told. */
  requested_by_name?: string | null;
  /** False when nobody asked: `requested_by_name` is then only who reviews it. Absent otherwise. */
  asked?: boolean;
  /** On a change to an app record. */
  record_facts?: RecordFacts;
  /** Whether this person asked for it. Absent from a server that does not say. */
  requested_by_viewer?: boolean;
  /** Null when the action posts, sends and creates nothing; absent from a server that does not say. */
  target?: ApprovalTarget | null;
  /** The guests a change to a Knowledge page concerns: of which room, and whether they read it afterwards. */
  guest_readers?: { room_name: string | null; reads: boolean };
  /** When its notification was last new: its place in Notifications and the bell. */
  listed_at?: string;
  /** That notification's own id: the server orders by it where the times are equal. */
  listed_id?: string;
};

export type ApprovalAction = AgentAction & ApprovalFacts;

/** What a response gives of an approval: on its own, or as an item that holds one. */
type ApprovalRow = {
  id?: string;
  action_id?: string;
  action?: string;
  params?: unknown;
  created_at?: string;
  review_level?: unknown;
  connected_tool?: unknown;
  content_withheld?: unknown;
  content_redacted?: unknown;
  proposer?: unknown;
  target?: unknown;
};
type ApprovalItem = ApprovalRow & { approval?: ApprovalRow | null; last_event_at?: string };

const LEVELS: readonly unknown[] = ['card', 'open', 'confirm'] satisfies ApprovalReviewLevel[];

/** Whether the response says everything the level stands on. A null target is an answer; an absent one is not. */
const saysEverything = (approval: ApprovalRow): boolean => LEVELS.includes(approval.review_level)
  && typeof approval.connected_tool === 'boolean' && typeof approval.content_withheld === 'boolean'
  && typeof approval.proposer === 'string' && approval.target !== undefined;

/**
 * The card's action, with everything the response said about it. A response
 * that leaves out how carefully to read the action, or a fact that decides
 * it, is read the most carefully.
 */
export function actionFromApproval(item: ApprovalItem): ApprovalAction {
  const approval: ApprovalRow = item.approval ?? item;
  const action = approval.action ?? '';
  return {
    ...(approval as Omit<AgentAction, 'id' | 'action' | 'params'>),
    id: approval.action_id ?? approval.id ?? '',
    action,
    params: (approval.params !== null && typeof approval.params === 'object' ? approval.params : {}) as Record<string, any>,
    created_at: approval.created_at ?? item.created_at,
    review_level: saysEverything(approval) ? approval.review_level as ApprovalReviewLevel : 'confirm',
    connected_tool: typeof approval.connected_tool === 'boolean' ? approval.connected_tool : action.startsWith('mcp__'),
    content_withheld: approval.content_withheld === true,
    content_redacted: approval.content_redacted === true,
    target: approval.target as ApprovalTarget | null | undefined,
    ...(item.last_event_at ? { listed_at: item.last_event_at, listed_id: item.id } : {}),
  };
}
