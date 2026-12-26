// Comments on a document, as the web reads and writes them (S6; the routes
// are S1's /api/documents/:id/comments). The server names each person it
// lets the viewer see (`author`, `agent`, `resolved_by` are null otherwise)
// and is the authority on every permission; the web only decides what to
// offer.

import type { SheetCommentAnchor, SheetCommentAnchorInput } from '@deft/sheet-schema';
import { blockText, type ReviewNode } from '@/lib/suggestion-review';
import { HIDDEN_COLLABORATOR } from '@/lib/collab-people';

export type { SheetCommentAnchor as SheetRangeAnchor, SheetCommentAnchorInput };
export type CommentPerson = { id: string; name: string } | null;
export type TextCommentAnchor = { from?: string; to?: string; quote?: string };
export type CommentAnchor = TextCommentAnchor | SheetCommentAnchor;
export type CommentReply = { id: string; body_json: unknown; author: CommentPerson; agent: CommentPerson; created_at: string; updated_at: string };
export type AgentThatCannotOpen = { user_id: string; name: string; message: string };
export type CommentThread = {
  id: string; block_id: string | null; anchor: CommentAnchor | null; body_json: unknown; author: CommentPerson; agent: CommentPerson;
  replies: CommentReply[]; resolved_at: string | null; resolved_by: CommentPerson; orphaned: boolean; created_at: string; updated_at: string;
  /** For the writer alone: the agents they asked here that cannot open the document now, and what to say of each. */
  agents_cannot_open?: AgentThatCannotOpen[];
};
/** A new text-selection comment draft. */
export type TextCommentDraft = { block_id: string; anchor: { from: string; to: string; quote: string } };
/** A new spreadsheet cell/range comment draft (corners only). */
export type SheetCommentDraft = { block_id: string; anchor: SheetCommentAnchorInput; label: string };
/** A new thread waiting for its text: either a text selection or a spreadsheet cell/range (corners only). */
export type CommentDraft = TextCommentDraft | SheetCommentDraft;
/** An open thread's place in the text, for the editor's highlights. */
export type CommentHighlight = { id: string; from: string; to: string };

export function isSheetRangeAnchor(anchor: CommentAnchor | null | undefined): anchor is SheetCommentAnchor {
  return !!anchor && typeof anchor === 'object' && 'kind' in anchor && anchor.kind === 'sheet_range';
}

export function isSheetCommentDraft(
  draft: CommentDraft,
): draft is { block_id: string; anchor: SheetCommentAnchorInput; label: string } {
  return 'kind' in draft.anchor && draft.anchor.kind === 'sheet_range';
}

export function sheetCommentOrphanLabel(anchor: Pick<SheetCommentAnchor, 'label'>): string {
  return anchor.label.includes(':')
    ? `Deleted range (was ${anchor.label})`
    : `Deleted cell (was ${anchor.label})`;
}

/** The longest comment typed here (S1 keeps up to 64 KB of editor JSON). */
export const MAX_COMMENT_CHARS = 10_000;

/**
 * A person picked from the composer's @ list: their id, the name the text shows after "@", and where their
 * "@{name}" is in the text (`from` at the "@", `to` just after the name). Each pick is bound to its own range,
 * not to its name, so two people of one name keep their own mentions however the text is edited (N1).
 */
export type CommentMention = { id: string; name: string; from: number; to: number };
export type CommentInline = { type: 'text'; text: string } | { type: 'nativeMention'; attrs: { kind: 'person'; id: string } };
export type CommentBodyJson = { type: 'doc'; content: Array<{ type: 'paragraph'; content?: CommentInline[] }> };

/** A character that can't continue a name, so "@Mia" isn't found inside "@Miagold" (the end of a name that was picked). */
const NAME_GOES_ON = /[\w-]/;
/** What may come before an "@" that starts a mention (lib/mention-suggestions.ts's mentionQueryAtCursor). */
const MENTION_STARTS_AFTER = /[\s(>]/;

/** True when `mention`'s range in `text` still reads "@{name}" and starts and ends a mention there. */
function mentionHolds(text: string, mention: CommentMention): boolean {
  if (!mention.id || !mention.name.trim() || mention.from < 0 || mention.to !== mention.from + 1 + mention.name.length) return false;
  if (text.slice(mention.from, mention.to) !== `@${mention.name}`) return false;
  if (mention.from > 0 && !MENTION_STARTS_AFTER.test(text[mention.from - 1]!)) return false;
  return !NAME_GOES_ON.test(text[mention.to] ?? '');
}

/**
 * A composer's text and the people picked in it (N1). `closedAt`: the "@" whose list was closed, by a pick or Escape; it
 * stays closed for that one.
 */
export type CommentComposerDraft = { text: string; mentions: CommentMention[]; closedAt?: number };

/** `mentions` after old text [from, to) was replaced by `inserted` characters: before it stay, after it move, touching it go. */
function shiftMentions(mentions: readonly CommentMention[], from: number, to: number, inserted: number): CommentMention[] {
  const shift = inserted - (to - from);
  const out: CommentMention[] = [];
  for (const mention of mentions) {
    if (mention.to <= from) out.push(mention);
    else if (mention.from >= to) out.push({ ...mention, from: mention.from + shift, to: mention.to + shift });
  }
  return out;
}

/**
 * The draft after the text changed to `next` (typing, deleting, pasting). `caret` is where the caret is after
 * the change (the field's selectionStart): the change ends there, which tells apart two places that read the
 * same, such as which of two "@Ann Lee" was deleted. Without it (or when it doesn't fit) the change is the span
 * between the texts' common start and end. A pick wholly before the change stays, one wholly after it moves with
 * the text, and one the change touches is let go, so its text stays text (N1). A pick whose text no longer reads
 * as its mention (a letter typed right after the name) is kept here and only counts again once it does
 * (commentBodyFromText checks each one).
 */
export function editCommentDraft(draft: CommentComposerDraft, next: string, caret?: number | null): CommentComposerDraft {
  const previous = draft.text;
  if (previous === next) return draft;
  const shortest = Math.min(previous.length, next.length);
  let tail = -1;
  if (typeof caret === 'number' && caret >= 0 && caret <= next.length) {
    const after = next.length - caret;
    if (after <= previous.length && next.slice(caret) === previous.slice(previous.length - after)) tail = after;
  }
  let head = 0;
  const headLimit = tail >= 0 ? Math.min(shortest, caret!, previous.length - tail) : shortest;
  while (head < headLimit && previous[head] === next[head]) head += 1;
  if (tail < 0) {
    tail = 0;
    while (tail < shortest - head && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
  }
  const changedTo = previous.length - tail;
  const { closedAt = -1 } = draft;
  // It moves with the text, and is forgotten once its "@" is gone.
  const closed = closedAt >= changedTo ? closedAt + next.length - previous.length : closedAt < head ? closedAt : -1;
  return {
    text: next, mentions: shiftMentions(draft.mentions, head, changedTo, next.length - tail - head), ...(closed >= 0 && { closedAt: closed }),
  };
}

/**
 * The draft after a person was picked for the "@" query at [from, to): "@{name} " replaces the query (the text
 * kept to `max` characters), the other picks move with the text, and the new pick is bound to its own range.
 */
export function pickCommentMention(
  draft: CommentComposerDraft, query: { from: number; to: number }, person: { id: string; name: string }, max = MAX_COMMENT_CHARS,
): CommentComposerDraft {
  const inserted = `@${person.name} `;
  const next = (draft.text.slice(0, query.from) + inserted + draft.text.slice(query.to)).slice(0, max);
  const picked: CommentMention = { id: person.id, name: person.name, from: query.from, to: query.from + 1 + person.name.length };
  const others = shiftMentions(draft.mentions, query.from, query.to, inserted.length);
  return { text: next, mentions: mentionHolds(next, picked) ? [...others, picked].sort((a, b) => a.from - b.from) : others };
}

/**
 * A comment's body from what was typed: one paragraph per line, as editor JSON of the document schema. Each
 * picked person whose "@{name}" is still at its own place in the text (`mentions`, CommentMention) becomes that
 * person's native mention node, the form S1 reads to tell them (6b final review I2); typed text that was never
 * picked, or whose pick was edited away, stays text.
 */
export function commentBodyFromText(text: string, mentions: readonly CommentMention[] = []): CommentBodyJson {
  const at = new Map<number, CommentMention>();
  for (const mention of [...mentions].sort((a, b) => a.from - b.from)) {
    if (mentionHolds(text, mention) && !at.has(mention.from)) at.set(mention.from, mention);
  }
  // The text as trimmed, read in place so the picks' offsets hold.
  let start = 0;
  let end = text.length;
  while (start < end && /\s/.test(text[start]!)) start += 1;
  while (end > start && /\s/.test(text[end - 1]!)) end -= 1;
  const paragraphs: CommentBodyJson['content'] = [];
  let line: CommentInline[] = [];
  let plain = '';
  const flush = () => {
    if (plain) line.push({ type: 'text', text: plain });
    plain = '';
  };
  const endLine = () => {
    flush();
    paragraphs.push(line.length ? { type: 'paragraph', content: line } : { type: 'paragraph' });
    line = [];
  };
  for (let i = start; i < end;) {
    const mention = at.get(i);
    if (mention && mention.to <= end) {
      flush();
      line.push({ type: 'nativeMention', attrs: { kind: 'person', id: mention.id } });
      i = mention.to;
      continue;
    }
    const char = text[i]!;
    if (char === '\r' || char === '\n') {
      endLine();
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    plain += char;
    i += 1;
  }
  endLine();
  return { type: 'doc', content: paragraphs };
}

/**
 * A comment's body as plain text, one line per block. A native mention gives no text here, so the panel and the
 * approval card read bodies through components/documents/comment-body.tsx, which names each mention for the viewer.
 */
export function commentBodyText(body: unknown): string {
  return body && typeof body === 'object' ? blockText(body as ReviewNode) : '';
}

/** Who wrote a comment: their name, "{person} via {agent}" for an agent's comment for someone, or "A collaborator". */
export function commentByline(comment: { author: CommentPerson; agent: CommentPerson }): { text: string; agent: boolean } {
  const author = comment.author?.name ?? HIDDEN_COLLABORATOR;
  if (!comment.agent) return { text: author, agent: false };
  if (comment.author && comment.author.id === comment.agent.id) return { text: comment.agent.name, agent: true };
  return { text: `${author} via ${comment.agent.name}`, agent: true };
}

/**
 * What the Comments tab says when its list is empty: "No resolved comments." on Resolved; on Open, "No open
 * comments." once every comment is resolved (VID-Q1), else "No comments yet." (with how to start one for
 * someone who can comment).
 */
export function commentsEmptyText(filter: 'open' | 'resolved', resolvedCount: number, canComment: boolean): string {
  if (filter === 'resolved') return 'No resolved comments.';
  if (resolvedCount > 0) return 'No open comments.';
  return canComment ? 'No comments yet. Select text in the document and choose Comment.' : 'No comments yet.';
}

/** The open threads that have a place in the text, for the editor's highlights. */
export function commentHighlights(threads: readonly CommentThread[] | null | undefined): CommentHighlight[] {
  const out: CommentHighlight[] = [];
  for (const thread of threads ?? []) {
    if (thread.resolved_at || thread.orphaned || !thread.anchor || isSheetRangeAnchor(thread.anchor)) continue;
    if (!thread.anchor.from || !thread.anchor.to) continue;
    out.push({ id: thread.id, from: thread.anchor.from, to: thread.anchor.to });
  }
  return out;
}
