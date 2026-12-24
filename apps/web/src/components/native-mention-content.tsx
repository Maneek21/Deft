'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeMentionKindSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { sanitizeHtml, type SanitizeMode } from '@/lib/sanitize';
import { NativeReferenceChip } from './native-reference-chip';

export function NativeMentionContent({ html, mode }: { html: string; mode?: SanitizeMode }) {
  const root = useRef<HTMLSpanElement>(null);
  const [atoms, setAtoms] = useState<Array<{ element: HTMLElement; kind: NativeMentionKind; id: string }>>([]);
  const safe = useMemo(() => sanitizeHtml(nativeMentionTokensToHtml(html), undefined, mode), [html, mode]);
  useEffect(() => {
    const next: typeof atoms = [];
    root.current?.querySelectorAll<HTMLElement>('span[data-deft-ref-kind][data-deft-ref-id]').forEach(element => {
      if (element.closest('pre, code, blockquote')) return;
      const kind = NativeMentionKindSchema.safeParse(element.dataset.deftRefKind);
      const id = ResourceOpaqueIdSchema.safeParse(element.dataset.deftRefId);
      if (kind.success && id.success) { element.textContent = ''; next.push({ element, kind: kind.data, id: id.data }); }
    });
    setAtoms(next);
  }, [safe]);
  return <><span ref={root} dangerouslySetInnerHTML={{ __html: safe }} />
    {atoms.map((atom, index) => createPortal(<NativeReferenceChip kind={atom.kind} id={atom.id} />, atom.element, index))}
  </>;
}
