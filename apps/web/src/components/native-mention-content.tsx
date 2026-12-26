'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeMentionKindSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { sanitizeHtml, type SanitizeMode } from '@/lib/sanitize';
import { NativeReferenceChip, NativeReferenceName } from './native-reference-chip';

export function NativeMentionContent({ html, mode }: { html: string; mode?: SanitizeMode }) {
  const root = useRef<HTMLSpanElement>(null);
  const [atoms, setAtoms] = useState<Array<{ element: HTMLElement; kind: NativeMentionKind; id: string; quoted: boolean }>>([]);
  const safe = useMemo(() => sanitizeHtml(nativeMentionTokensToHtml(html), undefined, mode), [html, mode]);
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
  return <><span ref={root} dangerouslySetInnerHTML={{ __html: safe }} />
    {atoms.map((atom, index) => createPortal(atom.quoted ? <NativeReferenceName kind={atom.kind} id={atom.id} quoted />
      : <NativeReferenceChip kind={atom.kind} id={atom.id} />, atom.element, index))}
  </>;
}
