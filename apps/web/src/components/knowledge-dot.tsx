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
// target over nothing else (KnowledgeDotLine). With a mouse it follows the
// last word of the message's last paragraph, like one more word, and never has
// a line of its own; where that is not safe (a message ending in a list, a
// quote, code or a table, or a clip) it stands beside the time
// (MessageEndDot).

import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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

/** The blocks a dot may end: a paragraph or a heading, not inside a list, a quote, code or a table. */
const ENDABLE = 'p, h1, h2, h3, h4, h5, h6';
const NOT_INLINE = 'li, blockquote, pre, code, table';
/** The end-of-words slot, shown with a mouse only. */
const END_SLOT = 'max-md:hidden pointer-coarse:hidden';

/**
 * Where the dot may follow the last word in a message's words: the block holding
 * the last text, when that block is a paragraph or a heading (or the words are
 * bare text), and nothing that is not safe holds it. Null: not safe here.
 */
export function endOfWordsBlock(words: Element): Element | null {
  const content = [...words.querySelectorAll('.message-content')].pop();
  if (!content) return null;
  const walker = content.ownerDocument.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let last: Node | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent?.trim() && !node.parentElement?.closest('[data-knowledge-end]')) last = node;
  }
  const holder = last?.parentElement;
  if (!holder || !content.contains(holder)) return null;
  const unsafe = holder.closest(NOT_INLINE);
  if (unsafe && content.contains(unsafe)) return null;
  const block = holder.closest(ENDABLE);
  if (block && content.contains(block)) return block;
  // Bare words: the text sits in the content itself, with no block around it.
  return [...content.children].some((child) => getComputedStyle(child).display === 'block') ? null : content;
}

/**
 * The node the slot goes before in `block`, so the dot follows the last word: past a trailing line break or
 * blank text it would sit alone on the next line. Null: at the very end.
 */
function endOfWordsBefore(block: Element, slot: Node): Node | null {
  let last = block.lastChild;
  while (last && (last === slot || (last.nodeType === Node.ELEMENT_NODE && (last as Element).tagName === 'BR')
    || (last.nodeType === Node.TEXT_NODE && !last.textContent?.trim()))) last = last.previousSibling;
  let before = last ? last.nextSibling : block.firstChild;
  if (before === slot) before = slot.nextSibling;
  return before;
}

type DotPlace = { slot: HTMLElement; afterWord: boolean };

/**
 * The dot with a mouse, placed once the words are on the page: after the last
 * word (endOfWordsBlock), with a space before it so a full line wraps it like a
 * word; otherwise beside the time (the row's [data-knowledge-time]). It finds
 * its row ([data-knowledge-row]) and the words ([data-knowledge-words]) from
 * where it is rendered. `inline` false (a clip) goes beside the time at once.
 * `words` is the text drawn, so a new text is placed again; and any later change
 * inside the words (a link or a chip drawn again after the slot, a paragraph
 * rewritten) is watched, and the slot put back after the last word.
 */
export function MessageEndDot({ mark, words, inline = true }: { mark: KnowledgeMark | null | undefined; words: string; inline?: boolean }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<DotPlace | null>(null);
  const shown = Boolean(mark);
  useLayoutEffect(() => {
    const row = anchor.current?.closest('[data-knowledge-row]');
    if (!shown || !row) { setPlace(null); return undefined; }
    const wordsEl = row.querySelector('[data-knowledge-words]');
    const time = row.querySelector<HTMLElement>('[data-knowledge-time]');
    const slot = document.createElement('span');
    slot.setAttribute('data-knowledge-end', '');
    // Mouse only: on a phone or by touch the space and the dot leave nothing in the words (no width, no copied space).
    slot.className = END_SLOT;
    let current: DotPlace | null = null;
    const settle = () => {
      const block = inline && wordsEl ? endOfWordsBlock(wordsEl) : null;
      let next: DotPlace | null;
      if (block) {
        const before = endOfWordsBefore(block, slot);
        if (slot.parentNode !== block || slot.nextSibling !== before) block.insertBefore(slot, before);
        next = { slot, afterWord: true };
      } else {
        slot.remove();
        next = time ? { slot: time, afterWord: false } : null;
      }
      if (next?.slot !== current?.slot) { current = next; setPlace(next); }
    };
    settle();
    // The slot's own moves and the dot drawn into it settle to the same place, so this never loops.
    const watch = wordsEl ? new MutationObserver(settle) : null;
    if (wordsEl) watch?.observe(wordsEl, { childList: true, subtree: true, characterData: true });
    return () => { watch?.disconnect(); slot.remove(); };
  }, [shown, inline, words]);
  return (
    <>
      <span ref={anchor} hidden />
      {mark && place && createPortal(
        place.afterWord
          ? <>{' '}<KnowledgeDot mark={mark} className="max-md:hidden pointer-coarse:hidden" /></>
          : <KnowledgeDot mark={mark} className="max-md:hidden pointer-coarse:hidden" />,
        place.slot,
      )}
    </>
  );
}
