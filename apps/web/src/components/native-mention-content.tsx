'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeMentionKindSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { sanitizeHtml, type SanitizeMode } from '@/lib/sanitize';
import type { CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { CustomEmojiImage } from './custom-emoji';
import {
  hasCustomShortcodeCandidate,
  INLINE_CUSTOM_EMOJI_CLASS,
  isUsableCustomEmojiContext,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  splitCustomEmojiText,
  type ChatCustomEmojiContext,
} from './chat-emoji-text';
import { NativeReferenceChip, NativeReferenceName } from './native-reference-chip';

const SKIP_EMOJI_SELECTOR =
  'pre, code, a, blockquote, [data-deft-ref-kind], [data-deft-display], [data-mention-id], [data-mention-name]';

type EmojiSlot = {
  element: HTMLElement;
  item: CustomEmojiItem;
  safe: string;
  context: ChatCustomEmojiContext;
};

export function NativeMentionContent({
  html,
  mode,
  customEmoji,
}: {
  html: string;
  mode?: SanitizeMode;
  customEmoji?: ChatCustomEmojiContext | null;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const [atoms, setAtoms] = useState<Array<{ element: HTMLElement; kind: NativeMentionKind; id: string; quoted: boolean }>>([]);
  const [emojiSlots, setEmojiSlots] = useState<EmojiSlot[]>([]);
  const safe = useMemo(() => sanitizeHtml(nativeMentionTokensToHtml(html), undefined, mode), [html, mode]);
  const emojiContext = isUsableCustomEmojiContext(customEmoji) ? customEmoji : null;
  useEffect(() => {
    const next: typeof atoms = [];
    root.current?.querySelectorAll<HTMLElement>('span[data-deft-ref-kind][data-deft-ref-id]').forEach(element => {
      if (element.closest('pre, code')) return;
      const kind = NativeMentionKindSchema.safeParse(element.dataset.deftRefKind);
      const id = ResourceOpaqueIdSchema.safeParse(element.dataset.deftRefId);
      if (kind.success && id.success) { element.textContent = ''; next.push({ element, kind: kind.data, id: id.data, quoted: Boolean(element.closest('blockquote')) }); }
    });
    setAtoms(next);
  }, [safe]);
  useEffect(() => {
    const container = root.current;
    if (!container || !emojiContext) {
      setEmojiSlots((prev) => (prev.length ? [] : prev));
      return;
    }
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (
        text.nodeValue &&
        hasCustomShortcodeCandidate(text.nodeValue) &&
        !text.parentElement?.closest(SKIP_EMOJI_SELECTOR)
      ) {
        textNodes.push(text);
      }
    }
    const next: EmojiSlot[] = [];
    const restores: Array<() => void> = [];
    let remaining = MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE;
    for (const textNode of textNodes) {
      if (remaining <= 0) {
        break;
      }
      const parts = splitCustomEmojiText(textNode.nodeValue ?? '', emojiContext.byName, remaining);
      let used = 0;
      for (const part of parts) {
        if (part.type === 'emoji') {
          used += 1;
        }
      }
      if (used === 0 || !textNode.parentNode) {
        continue;
      }
      remaining -= used;
      const inserted: Node[] = [];
      for (const part of parts) {
        if (part.type === 'text') {
          inserted.push(document.createTextNode(part.value));
        } else {
          const mount = document.createElement('span');
          mount.dataset.customEmoji = part.item.name;
          mount.className = INLINE_CUSTOM_EMOJI_CLASS;
          Object.assign(mount.style, {
            width: '1em',
            height: '1em',
            verticalAlign: 'baseline',
          });
          inserted.push(mount);
          next.push({
            element: mount,
            item: part.item,
            safe,
            context: emojiContext,
          });
        }
      }
      const fragment = document.createDocumentFragment();
      for (const node of inserted) {
        fragment.appendChild(node);
      }
      textNode.parentNode.replaceChild(fragment, textNode);
      restores.push(() => {
        const first = inserted[0];
        const host = first?.parentNode;
        if (!host || !container.contains(host)) {
          return;
        }
        host.insertBefore(textNode, first);
        for (const node of inserted) {
          if (node.parentNode === host) {
            host.removeChild(node);
          }
        }
      });
    }
    setEmojiSlots(next);
    return () => {
      for (let i = restores.length - 1; i >= 0; i -= 1) {
        restores[i]!();
      }
    };
  }, [safe, emojiContext]);
  return <><span ref={root} dangerouslySetInnerHTML={{ __html: safe }} />
    {atoms.map((atom, index) => createPortal(atom.quoted ? <NativeReferenceName kind={atom.kind} id={atom.id} quoted />
      : <NativeReferenceChip kind={atom.kind} id={atom.id} />, atom.element, index))}
    {emojiContext &&
      emojiSlots.map((slot, index) =>
        slot.safe === safe && slot.context === emojiContext
          ? createPortal(
              <CustomEmojiImage
                emoji={slot.item}
                size={18}
                sessionScope={emojiContext.sessionScope}
                role={emojiContext.role}
              />,
              slot.element,
              `ce-${index}-${slot.item.id}`,
            )
          : null,
      )}
  </>;
}
