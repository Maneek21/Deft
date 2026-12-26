// An agent's suggested edit to a document, as its asker reviews it (spec 5.7;
// plan Task M9). The server side is M6's (apps/api/src/lib/document-suggestions.ts):
// - GET /api/documents/:id/suggestions gives each viewer their own pending
//   suggestions in `mine` and everyone else's only as { pending, asker_name };
// - GET /api/documents/:id/suggestions/:sid (the asker only: 403 NOT_REQUESTER
//   or 404 to anyone else) gives each changed block before and after, whether
//   it changed since (`conflict`), and the document revision it was read at;
// - POST …/apply { block_ids, revision } applies the blocks chosen as reviewed
//   at that revision: 409 REVISION_CHANGED when the document moved on, and
//   the review is read again (carry-forward 2);
// - POST …/reject takes no body.
// Nothing here reads a person's name from an id: the page does that through
// the viewer's own members list (lib/collab-people.ts).

import { embedPlainLink } from '@deft/doc-schema/embeds';
import { blockOfChange, listPointChanges, listWithPoints } from '@deft/doc-schema/list-points';
import { ownAppName } from '@/lib/collab-people';
import type { SuggestionPreviewModel } from '@/lib/editor/suggestion-preview';

/** A TipTap block, as the review route sends it. */
export type ReviewNode = { type?: string; text?: string; attrs?: Record<string, unknown> | null; content?: ReviewNode[] | null };

export type ReviewBlock = {
  block_id: string; before: ReviewNode | null; after: ReviewNode | null; conflict: boolean;
  /**
   * The block just before it in the proposed document, by id only (null when it is first, or for a removed block):
   * where the preview puts a new block, through proposalOrder. Absent from older servers.
   */
  previous_block_id?: string | null;
  /** Set on a point of a list (pointByPoint): the whole list's change, as the server sent it. */
  list?: ReviewBlock;
};

export type SuggestionReview = {
  id: string;
  status: string;
  asker: { id: string; name: string };
  blocks: ReviewBlock[];
  revision: number;
  summary: string;
  created_at: string;
  expires_at: string;
};

export type SuggestionSummary = {
  id: string; status: string; summary: string; created_at: string; expires_at: string; block_count: number;
  /** The agent that made it, by id only (named through the viewer's members list). Absent from older servers. */
  agent_user_id?: string;
  /** Set, or null, when the person's own app made it: `agent_user_id` is then their own id. Absent on an agent's. */
  app_name?: string | null;
};

/** Who made a suggestion, as the asker reads it: their own app by its name, an agent by their members list, null when that doesn't name it. */
export const suggestionMaker = (s: Pick<SuggestionSummary, 'agent_user_id' | 'app_name'>, names: ReadonlyMap<string, string>): string | null =>
  (s.app_name !== undefined ? ownAppName(s.app_name) : (s.agent_user_id && names.get(s.agent_user_id)) || null);

export type SuggestionList = { mine: SuggestionSummary[]; others: Array<{ pending: number; asker_name: string }> };

/**
 * The review's blocks in the order the document shows them (polish2 P1): `order` is suggestionDisplayOrder's ids, from
 * the live editor. Blocks it doesn't list follow in review order; with no order (no live editor) it is the review order.
 */
export function inDisplayOrder<T extends { block_id: string }>(blocks: readonly T[], order: readonly string[] | null | undefined): T[] {
  if (!order || order.length === 0) return [...blocks];
  const rank = new Map(order.map((id, at) => [id, at]));
  return blocks.map((block, at) => ({ block, at }))
    .sort((p, q) => (rank.get(p.block.block_id) ?? order.length + p.at) - (rank.get(q.block.block_id) ?? order.length + q.at))
    .map(({ block }) => block);
}

/**
 * The review with each point of a changed list as a change of its own, named by an id the apply route takes. A list
 * that changed since stays one change: its points as they were are not what is there now.
 */
export function pointByPoint(review: SuggestionReview): SuggestionReview {
  return { ...review, blocks: review.blocks.flatMap((block) => {
    const points = block.conflict ? null : listPointChanges(block.block_id, block.before, block.after);
    return points?.map((point) => ({
      block_id: point.id, conflict: false, previous_block_id: null, list: block,
      before: point.before && { ...block.before, content: [point.before] },
      after: point.after && { ...block.after, content: [point.after] },
    })) ?? [block];
  }) };
}

/** The review's blocks as the document has them: a list once, however many of its points are changes. */
const documentBlocks = (blocks: readonly ReviewBlock[]) => [...new Set(blocks.map((block) => block.list ?? block))];

/** The number the editor's marker has for the review's change number `index` (both 1..m): a list has one marker. */
export function markerIndexOf(blocks: readonly ReviewBlock[], index: number): number {
  const block = blocks[index - 1];
  return block ? documentBlocks(blocks).indexOf(block.list ?? block) + 1 : index;
}

export type ReviewRow = { blockId: string; state: 'added' | 'removed' | 'changed'; conflict: boolean; selected: boolean };

/** Each changed block of the review, in its order: added (no before), removed (no after) or changed, its conflict, and whether it is chosen. */
export function reviewModel(r: SuggestionReview, selected: Set<string>): ReviewRow[] {
  return r.blocks.map((block) => ({
    blockId: block.block_id,
    state: block.before === null ? 'added' : block.after === null ? 'removed' : 'changed',
    conflict: block.conflict === true,
    selected: selected.has(block.block_id),
  }));
}

/**
 * What the live editor draws in place for the review (DOCS-UI U6, through U5's SuggestionPreview): its blocks in
 * review order, the ticked ones, and the change last activated in the panel (its number, 1..m). Null when there is
 * nothing to draw: no review open, not loaded, refused (the panel then reports none) or no longer pending.
 */
export function suggestionPreviewModel(review: SuggestionReview | null | undefined, selected: ReadonlySet<string>, activeIndex: number | null): SuggestionPreviewModel | null {
  if (!review || review.status !== 'pending') return null;
  if (!review.blocks.some((block) => block.list)) return { blocks: review.blocks, selected, activeIndex };
  const chosen = new Set<string>();
  const blocks = documentBlocks(review.blocks).map((block) => {
    const changes = review.blocks.filter((point) => point.list === block).map((point) => point.block_id);
    if (changes.length === 0) {
      if (selected.has(block.block_id)) chosen.add(block.block_id);
      return block;
    }
    if (!changes.some((id) => selected.has(id))) return { ...block, changes };
    chosen.add(block.block_id);
    return { ...block, changes, after: listWithPoints(block.block_id, block.before!, block.after!, selected) };
  });
  return { blocks, selected: chosen, activeIndex: activeIndex === null ? null : markerIndexOf(review.blocks, activeIndex) };
}

/** A block as plain text, for the tracked-changes view: lines for list items and rows, an image's alt, an embed's name and address. */
export function blockText(node: ReviewNode | null | undefined): string {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  const embed = embedPlainLink(node);
  if (embed) return `${embed.text}: ${embed.href}`;
  if (node.type === 'image') return typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
  const children = Array.isArray(node.content) ? node.content : [];
  const inline = children.every((child) => child?.type === 'text' || child?.type === 'hardBreak' || child?.type === 'nativeMention');
  if (inline) return children.map(blockText).join('');
  return children.map(blockText).filter(Boolean).join(node.type === 'tableRow' ? '\t' : '\n');
}

export const suggestionReviewHref = (documentId: string, suggestionId: string) =>
  `/d/${encodeURIComponent(documentId)}?review=${encodeURIComponent(suggestionId)}`;

const suggestionPath = (documentId: string, suggestionId: string) =>
  `/api/documents/${encodeURIComponent(documentId)}/suggestions/${encodeURIComponent(suggestionId)}`;

/** What the review says when the document moved on since it was read (409 REVISION_CHANGED); it is read again. */
export const REVISION_CHANGED_NOTICE = 'The document changed since you opened this review, so the changes were loaded again. Check them and accept again.';
/** What the review says when the document moved on and reading it again failed: nothing old is shown as current. */
export const REVISION_REFRESH_FAILED_NOTICE = 'The document changed since you opened this review, and the changes couldn’t be loaded again. Try again.';

const OFFLINE = 'Could not reach the server. Check your connection and try again.';

export type ApplyOutcome =
  | { kind: 'applied'; status: 'accepted' | 'partially_accepted'; appliedBlockIds: string[] }
  | { kind: 'changed'; message: string }
  | { kind: 'refused'; code: string | null; message: string };

type Poster = { post: (path: string, body?: unknown) => Promise<Response> };

async function refusalOf(res: Response, fallback: string): Promise<{ code: string | null; message: string }> {
  const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  return {
    code: typeof body?.code === 'string' ? body.code : null,
    message: typeof body?.error === 'string' && body.error.trim() ? body.error : fallback,
  };
}

/**
 * Applies the chosen blocks (or 'all') of the suggestion under review, with
 * the revision the review was read at (carry-forward 2). A document that
 * moved on answers `changed`: the caller reads the review again and says so.
 */
export async function applySuggestionBlocks(client: Poster, i: { documentId: string; review: SuggestionReview; blockIds: string[] | 'all' }): Promise<ApplyOutcome> {
  if (i.blockIds !== 'all' && i.blockIds.length === 0) return { kind: 'refused', code: null, message: 'Choose at least one change to accept.' };
  let res: Response;
  try {
    res = await client.post(`${suggestionPath(i.documentId, i.review.id)}/apply`, { block_ids: i.blockIds, revision: i.review.revision });
  } catch {
    return { kind: 'refused', code: null, message: OFFLINE };
  }
  if (res.ok) {
    const body = await res.json().catch(() => null) as { status?: unknown; applied_block_ids?: unknown } | null;
    const status = body?.status === 'partially_accepted' ? 'partially_accepted' : 'accepted';
    const ids = body?.applied_block_ids;
    const applied = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    // A list whose every point was chosen is answered by its own id: counted by the changes that were chosen.
    const chosen = i.blockIds === 'all' ? applied : i.blockIds.filter((id) => applied.includes(id) || applied.includes(blockOfChange(id)));
    return { kind: 'applied', status, appliedBlockIds: chosen };
  }
  const refusal = await refusalOf(res, 'Could not apply the changes.');
  if (res.status === 409 && (refusal.code === 'REVISION_CHANGED' || refusal.code === 'REVIEW_IN_DOCUMENT')) {
    return { kind: 'changed', message: REVISION_CHANGED_NOTICE };
  }
  return { kind: 'refused', ...refusal };
}

/**
 * What the review does with an apply's outcome: applied, it is settled (with
 * what to tell the person); the document moved on, the review is read again
 * first and then the person is told (carry-forward 2); refused, they are told
 * why and the review stays as it is.
 */
export async function handleApplyOutcome(outcome: ApplyOutcome, totalBlocks: number, then: {
  /** Reads the review again; true once the new revision is shown, false when it couldn't be read (fix round 1, I5). */
  reload: () => Promise<boolean>; settled: (message: string) => void; say: (message: string) => void;
}): Promise<void> {
  if (outcome.kind === 'applied') {
    then.settled(outcome.status === 'accepted'
      ? 'Accepted. The changes are in the document.'
      : `Accepted ${outcome.appliedBlockIds.length} of ${totalBlocks} changes.`);
    return;
  }
  if (outcome.kind === 'changed') {
    then.say((await then.reload()) ? outcome.message : REVISION_REFRESH_FAILED_NOTICE);
    return;
  }
  then.say(outcome.message);
}

/** Rejects the suggestion (no body). */
export async function rejectSuggestionReview(client: Poster, documentId: string, suggestionId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const res = await client.post(`${suggestionPath(documentId, suggestionId)}/reject`);
    if (res.ok) return { ok: true };
    return { ok: false, message: (await refusalOf(res, 'Could not reject the suggestion.')).message };
  } catch {
    return { ok: false, message: OFFLINE };
  }
}

/** "{agent} has {N} suggested changes for you"; `agent` null when more than one agent made them. */
export function suggestionBannerText(agent: string | null, count: number): string {
  const changes = `${count} suggested change${count === 1 ? '' : 's'}`;
  return agent === null ? `Agents have ${changes} for you` : `${agent} has ${changes} for you`;
}
