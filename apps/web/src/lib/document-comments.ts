// Comments on a document, as the web reads and writes them (S6; the routes
// are S1's /api/documents/:id/comments). The server names each person it
// lets the viewer see (`author`, `agent`, `resolved_by` are null otherwise)
// and is the authority on every permission; the web only decides what to
// offer.

import { blockText, type ReviewNode } from '@/lib/suggestion-review';
import { HIDDEN_COLLABORATOR } from '@/lib/collab-people';

export type CommentPerson = { id: string; name: string } | null;
export type CommentAnchor = { from?: string; to?: string; quote?: string };
export type CommentReply = { id: string; body_json: unknown; author: CommentPerson; agent: CommentPerson; created_at: string; updated_at: string };
export type CommentThread = {
  id: string; block_id: string | null; anchor: CommentAnchor | null; body_json: unknown; author: CommentPerson; agent: CommentPerson;
  replies: CommentReply[]; resolved_at: string | null; resolved_by: CommentPerson; orphaned: boolean; created_at: string; updated_at: string;
};
/** A new thread waiting for its text: the block and the selection it is on (lib/comment-anchors.ts). */
export type CommentDraft = { block_id: string; anchor: { from: string; to: string; quote: string } };
/** An open thread's place in the text, for the editor's highlights. */
export type CommentHighlight = { id: string; from: string; to: string };

/** The longest comment typed here (S1 keeps up to 64 KB of editor JSON). */
export const MAX_COMMENT_CHARS = 10_000;

/** A comment's body from what was typed: one paragraph per line, as editor JSON of the document schema. */
export function commentBodyFromText(text: string): { type: 'doc'; content: Array<{ type: 'paragraph'; content?: Array<{ type: 'text'; text: string }> }> } {
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => (line ? { type: 'paragraph' as const, content: [{ type: 'text' as const, text: line }] } : { type: 'paragraph' as const })),
  };
}

/** A comment's body as plain text, one line per block. */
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

/** The open threads that have a place in the text, for the editor's highlights. */
export function commentHighlights(threads: readonly CommentThread[] | null | undefined): CommentHighlight[] {
  const out: CommentHighlight[] = [];
  for (const thread of threads ?? []) {
    if (thread.resolved_at || thread.orphaned || !thread.anchor?.from || !thread.anchor.to) continue;
    out.push({ id: thread.id, from: thread.anchor.from, to: thread.anchor.to });
  }
  return out;
}
