'use client';

// The green dot (170): beside a message or a document's title when it was
// captured as Knowledge, opening the page. Which page and what it says come
// from lib/knowledge-dot.ts.
//
// An 8px dot in the "done" green (--success: #33693F light, #7CC593 dark,
// 3:1 and better on every surface), full strength. Its link is 16px, and 44px
// by touch through a ring around it that takes no room. The words are its
// accessible name and its tooltip.
//
// In a chat, a phone or a touch screen shows no dot in the words. The dot is a
// badge on the message's "…" instead (KnowledgeBadge), whose corner the message
// keeps free with or without a dot, so a capture never moves a word; the "…"
// names it and its first action opens the page. By touch on a wider screen
// (a tablet) the dot takes a line of its own under the words, its 44px
// target over nothing else (KnowledgeDotLine); with a mouse it ends the words,
// as "(edited)" does.

import { documentKnowledgeMark, knowledgeDotLabel, knowledgeHref, type DocumentKnowledgePage, type KnowledgeMark } from '@/lib/knowledge-dot';

export const KNOWLEDGE_DOT_COLOR = 'var(--success)';

export function KnowledgeDot({ mark, className = '' }: { mark: KnowledgeMark | null | undefined; className?: string }) {
  if (!mark) return null;
  const label = knowledgeDotLabel(mark);
  return (
    <a
      href={knowledgeHref(mark.slug)}
      aria-label={label}
      title={label}
      data-knowledge-dot=""
      className={`relative inline-flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full align-middle hover:bg-[var(--success-container)] pointer-coarse:before:absolute pointer-coarse:before:-inset-3.5 pointer-coarse:before:rounded-full pointer-coarse:before:content-[''] print:hidden ${className}`}
    >
      <span aria-hidden="true" className="block h-2 w-2 rounded-full" style={{ background: KNOWLEDGE_DOT_COLOR }} />
    </a>
  );
}

/**
 * The dot as a badge on a message's "…", above the right of its icon, inside
 * the button's own target. Only a mark: the button's name says it, and its
 * first action opens the page. The caller places it for its button's size, so
 * it never covers the icon, and says where it shows (by touch, on a phone).
 */
export function KnowledgeBadge({ mark, className = '' }: { mark: KnowledgeMark | null | undefined; className?: string }) {
  if (!mark) return null;
  return (
    <span aria-hidden="true" data-knowledge-badge=""
      className={`pointer-events-none absolute h-2 w-2 rounded-full print:hidden ${className}`}
      style={{ background: KNOWLEDGE_DOT_COLOR }} />
  );
}

/**
 * The dot on a line of its own under a message's words: by touch on a wider
 * screen only, where the message has no "…" of its own. A 44px link at the
 * start of the line, clear of the message's tools at the top right and of a
 * panel lying over the right of the chat.
 */
export function KnowledgeDotLine({ mark }: { mark: KnowledgeMark | null | undefined }) {
  if (!mark) return null;
  const label = knowledgeDotLabel(mark);
  return (
    <a
      href={knowledgeHref(mark.slug)}
      aria-label={label}
      title={label}
      data-knowledge-dot=""
      data-knowledge-line=""
      className="hidden h-11 w-11 items-center justify-center rounded-full hover:bg-[var(--success-container)] md:pointer-coarse:flex print:hidden"
    >
      <span aria-hidden="true" className="block h-2 w-2 rounded-full" style={{ background: KNOWLEDGE_DOT_COLOR }} />
    </a>
  );
}

/** The dot by a document's title: the newest page made from it, when there is one the viewer can open. */
export function DocumentKnowledgeDot({ pages, className = '' }: { pages: readonly DocumentKnowledgePage[] | undefined; className?: string }) {
  return <KnowledgeDot mark={documentKnowledgeMark(pages)} className={className} />;
}
