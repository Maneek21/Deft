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
// In a chat, a phone or a touch screen shows the dot in its own 44px corner
// instead (KnowledgeDotSlot), beside the message's "…": the message keeps that
// corner free, so the target lies over no words, no "edited" and no other
// message, and the inline dot is hidden there.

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
 * The dot in a message's own corner, by touch (a phone, or any coarse
 * pointer): a 44px link with the 8px dot in its middle. The caller places it
 * and keeps the room for it; with a fine pointer it is hidden and the inline
 * dot shows.
 */
export function KnowledgeDotSlot({ mark, className = '' }: { mark: KnowledgeMark | null | undefined; className?: string }) {
  if (!mark) return null;
  const label = knowledgeDotLabel(mark);
  return (
    <a
      href={knowledgeHref(mark.slug)}
      aria-label={label}
      title={label}
      data-knowledge-dot=""
      data-knowledge-slot=""
      className={`hidden h-11 w-11 items-center justify-center rounded-full hover:bg-[var(--success-container)] max-md:flex pointer-coarse:flex print:hidden ${className}`}
    >
      <span aria-hidden="true" className="block h-2 w-2 rounded-full" style={{ background: KNOWLEDGE_DOT_COLOR }} />
    </a>
  );
}

/** The dot by a document's title: the newest page made from it, when there is one the viewer can open. */
export function DocumentKnowledgeDot({ pages, className = '' }: { pages: readonly DocumentKnowledgePage[] | undefined; className?: string }) {
  return <KnowledgeDot mark={documentKnowledgeMark(pages)} className={className} />;
}
