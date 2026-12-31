'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeMentionKindSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { sanitizeHtml, type SanitizeMode } from '@/lib/sanitize';
import type { CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { CustomEmojiImage } from './custom-emoji';
import {
  CUSTOM_SHORTCODE_RE,
  findPlainUrlRanges,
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
};

type MountedEmojiState = {
  safe: string;
  restores: Array<() => void>;
  candidateNames: ReadonlySet<string>;
  matchedByName: ReadonlyMap<string, { id: string; image_url: string }>;
};

function restoreMountedEmoji(ref: { current: MountedEmojiState | null }): void {
  const applied = ref.current;
  if (!applied) {
    return;
  }
  ref.current = null;
  for (let i = applied.restores.length - 1; i >= 0; i -= 1) {
    applied.restores[i]!();
  }
}

function matchesAppliedCatalog(
  applied: MountedEmojiState,
  byName: ReadonlyMap<string, CustomEmojiItem>,
): boolean {
  for (const name of applied.candidateNames) {
    const prev = applied.matchedByName.get(name);
    const next = byName.get(name);
    if (!prev && !next) {
      continue;
    }
    if (!prev || !next || prev.id !== next.id || prev.image_url !== next.image_url) {
      return false;
    }
  }
  return true;
}

export function NativeMentionContent({
  html,
  mode,
  customEmoji,
  className,
}: {
  html: string;
  mode?: SanitizeMode;
  customEmoji?: ChatCustomEmojiContext | null;
  className?: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const mountedEmojiRef = useRef<MountedEmojiState | null>(null);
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
    return () => {
      restoreMountedEmoji(mountedEmojiRef);
    };
  }, []);
  useEffect(() => {
    const container = root.current;
    if (!container || !emojiContext) {
      restoreMountedEmoji(mountedEmojiRef);
      setEmojiSlots((prev) => (prev.length ? [] : prev));
      return;
    }
    const applied = mountedEmojiRef.current;
    if (applied && applied.safe === safe && matchesAppliedCatalog(applied, emojiContext.byName)) {
      return;
    }
    restoreMountedEmoji(mountedEmojiRef);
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
    const candidateNames = new Set<string>();
    const matchedByName = new Map<string, { id: string; image_url: string }>();
    const next: EmojiSlot[] = [];
    const restores: Array<() => void> = [];
    let remaining = MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE;
    for (const textNode of textNodes) {
      const rawText = textNode.nodeValue ?? '';
      const urlRanges = findPlainUrlRanges(rawText);
      let urlIdx = 0;
      for (const match of rawText.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
        const start = match.index!;
        const end = start + match[0].length;
        while (urlIdx < urlRanges.length && urlRanges[urlIdx]![1] <= start) {
          urlIdx += 1;
        }
        if (urlIdx < urlRanges.length && urlRanges[urlIdx]![0] < end) {
          continue;
        }
        const name = match[1]!;
        candidateNames.add(name);
        if (!matchedByName.has(name)) {
          const item = emojiContext.byName.get(name);
          if (item) {
            matchedByName.set(name, { id: item.id, image_url: item.image_url });
          }
        }
      }
      if (remaining <= 0) {
        continue;
      }
      const parts = splitCustomEmojiText(rawText, emojiContext.byName, remaining);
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
          inserted.push(mount);
          next.push({
            element: mount,
            item: part.item,
            safe,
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
    mountedEmojiRef.current = {
      safe,
      restores,
      candidateNames,
      matchedByName,
    };
    setEmojiSlots((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, [safe, emojiContext]);
  return <><span ref={root} className={className} dangerouslySetInnerHTML={{ __html: safe }} />
    {atoms.map((atom, index) => createPortal(atom.quoted ? <NativeReferenceName kind={atom.kind} id={atom.id} quoted />
      : <NativeReferenceChip kind={atom.kind} id={atom.id} />, atom.element, index))}
    {emojiContext &&
      emojiSlots.map((slot, index) => {
        if (slot.safe !== safe) {
          return null;
        }
        const current = emojiContext.byName.get(slot.item.name);
        if (
          !current ||
          current.id !== slot.item.id ||
          current.image_url !== slot.item.image_url
        ) {
          return null;
        }
        return createPortal(
          <CustomEmojiImage
            emoji={current}
            size={18}
            sessionScope={emojiContext.sessionScope}
            role={emojiContext.role}
            inline
          />,
          slot.element,
          `ce-${index}-${slot.item.id}`,
        );
      })}
  </>;
}
