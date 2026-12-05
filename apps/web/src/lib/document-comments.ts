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

/** A person picked from the composer's @ list: their id, and the name the text shows after "@". */
export type CommentMention = { id: string; name: string };
export type CommentInline = { type: 'text'; text: string } | { type: 'nativeMention'; attrs: { kind: 'person'; id: string } };
export type CommentBodyJson = { type: 'doc'; content: Array<{ type: 'paragraph'; content?: CommentInline[] }> };

/** A character that can't continue a name, so "@Mia" isn't found inside "@Miagold" (the composer's @ query reads [\w-]). */
const NAME_GOES_ON = /[\w-]/;
/** What may come before an "@" that starts a mention (lib/mention-suggestions.ts's mentionQueryAtCursor). */
const MENTION_STARTS_AFTER = /[\s(>]/;

/**
 * A comment's body from what was typed: one paragraph per line, as editor JSON of the document schema. Each
 * "@{name}" of a person picked from the @ list (`mentions`, in the order picked) becomes that person's native
 * mention node, the form S1 reads to tell them (6b final review I2); typed text that was never picked stays text.
 */
export function commentBodyFromText(text: string, mentions: readonly CommentMention[] = []): CommentBodyJson {
  // The ids picked for each name, in order: two people of one name are each taken once, the last again after that.
  const byName = new Map<string, string[]>();
  for (const mention of mentions) {
    if (!mention.id || !mention.name.trim()) continue;
    byName.set(mention.name, [...(byName.get(mention.name) ?? []), mention.id]);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const taken = new Map<string, number>();
  const take = (name: string) => {
    const ids = byName.get(name)!;
    const index = taken.get(name) ?? 0;
    taken.set(name, index + 1);
    return ids[Math.min(index, ids.length - 1)]!;
  };
  const inline = (line: string): CommentInline[] => {
    const out: CommentInline[] = [];
    let plain = '';
    for (let at = 0; at < line.length;) {
      if (line[at] === '@' && (at === 0 || MENTION_STARTS_AFTER.test(line[at - 1]!))) {
        const name = names.find((candidate) => line.startsWith(candidate, at + 1) && !NAME_GOES_ON.test(line[at + 1 + candidate.length] ?? ''));
        if (name) {
          if (plain) out.push({ type: 'text', text: plain });
          plain = '';
          out.push({ type: 'nativeMention', attrs: { kind: 'person', id: take(name) } });
          at += 1 + name.length;
          continue;
        }
      }
      plain += line[at];
      at += 1;
    }
    if (plain) out.push({ type: 'text', text: plain });
    return out;
  };
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => {
      const content = line ? inline(line) : [];
      return content.length ? { type: 'paragraph' as const, content } : { type: 'paragraph' as const };
    }),
  };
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

/** The open threads that have a place in the text, for the editor's highlights. */
export function commentHighlights(threads: readonly CommentThread[] | null | undefined): CommentHighlight[] {
  const out: CommentHighlight[] = [];
  for (const thread of threads ?? []) {
    if (thread.resolved_at || thread.orphaned || !thread.anchor?.from || !thread.anchor.to) continue;
    out.push({ id: thread.id, from: thread.anchor.from, to: thread.anchor.to });
  }
  return out;
}
