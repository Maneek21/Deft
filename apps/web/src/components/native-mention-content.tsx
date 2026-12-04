'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeMentionKindSchema, ResourceOpaqueIdSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared';
import { sanitizeHtml } from '@/lib/sanitize';
import { CustomEmoji } from './custom-emoji';
import { NativeReferenceChip } from './native-reference-chip';

export function NativeMentionContent({ html }: { html: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const [atoms, setAtoms] = useState<Array<{ element: HTMLElement; kind: NativeMentionKind; id: string }>>([]);
  const [emojiAtoms, setEmojiAtoms] = useState<Array<{ element: HTMLElement; value: string }>>([]);
  const safe = useMemo(() => sanitizeHtml(nativeMentionTokensToHtml(html)), [html]);
  useEffect(() => {
    const next: typeof atoms = [];
    root.current?.querySelectorAll<HTMLElement>('span[data-deft-ref-kind][data-deft-ref-id]').forEach(element => {
      if (element.closest('pre, code, blockquote')) return;
      const kind = NativeMentionKindSchema.safeParse(element.dataset.deftRefKind);
      const id = ResourceOpaqueIdSchema.safeParse(element.dataset.deftRefId);
      if (kind.success && id.success) { element.textContent = ''; next.push({ element, kind: kind.data, id: id.data }); }
    });
    setAtoms(next);
    const emojiNext: typeof emojiAtoms = [];
    if (root.current) {
      root.current.querySelectorAll<HTMLElement>('span[data-deft-emoji-value]').forEach(element => {
        emojiNext.push({ element, value: element.dataset.deftEmojiValue! });
      });
      const walker = document.createTreeWalker(root.current, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = []; let current;
      while ((current = walker.nextNode())) nodes.push(current as Text);
      for (const text of nodes) {
        if (text.parentElement?.closest('pre, code, a, [data-deft-ref-kind], [data-deft-emoji-value]')) continue;
        const value = text.textContent ?? ''; const fragment = document.createDocumentFragment(); let offset = 0;
        for (const match of value.matchAll(/:([a-zA-Z0-9_]+):/g)) {
          fragment.append(value.slice(offset, match.index));
          const element = document.createElement('span'); element.dataset.deftEmojiValue = match[0]; fragment.append(element);
          emojiNext.push({ element, value: match[0] }); offset = match.index! + match[0].length;
        }
        if (offset) { fragment.append(value.slice(offset)); text.replaceWith(fragment); }
      }
    }
    setEmojiAtoms(emojiNext);
  }, [safe]);
  return <><span ref={root} dangerouslySetInnerHTML={{ __html: safe }} />
    {emojiAtoms.map((atom, index) => createPortal(<CustomEmoji value={atom.value} />, atom.element, `emoji-${index}`))}
    {atoms.map((atom, index) => createPortal(<NativeReferenceChip kind={atom.kind} id={atom.id} />, atom.element, index))}
  </>;
}
