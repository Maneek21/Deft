'use client';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { FileText } from 'lucide-react';
import { nativeMentionRef, type NativeMentionKind } from '@deft/shared';
import { resolveNativeReference, nativeMentionSessionKey, type NativeProjection } from '@/lib/native-mentions';
import { UserProfileCard } from './user-profile-card';
import { useChatContext } from '@/lib/chat-context';

/**
 * Where a chip links. A document (drives S3) always opens at /d/<id>, and
 * only once the resolver has said the viewer can open it: its title comes
 * from that answer (POST /api/native-mentions/resolve, F3), so someone who
 * can't open it sees "Unavailable reference", never the title.
 */
export function nativeChipHref(kind: NativeMentionKind, id: string, item: NativeProjection | null): string | null {
  if (!item || item.state !== 'available') return null;
  if (kind === 'document') return `/d/${encodeURIComponent(id)}`;
  return item.href ?? null;
}

export function NativeReferenceChip({ kind, id }: { kind: NativeMentionKind; id: string }) {
  const ref = useMemo(() => nativeMentionRef(kind, id), [kind, id]);
  const [resolved, setResolved] = useState<{ key: string; item: NativeProjection } | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const { openDmWith } = useChatContext();
  const key = nativeMentionSessionKey();
  useEffect(() => {
    let live = true;
    const update = () => { const session = nativeMentionSessionKey();
      void resolveNativeReference(ref).then(item => { if (live) setResolved({ key: session, item }); }); };
    update();
    window.addEventListener('focus', update);
    const timer = setInterval(update, 30_000);
    return () => { live = false; clearInterval(timer); window.removeEventListener('focus', update); };
  }, [ref]);
  const item = resolved?.key === key ? resolved.item : null;
  const css = 'inline-flex items-center rounded px-1 text-[0.95em] font-medium';
  const style = { background: 'var(--surface-container-high)', color: 'var(--text-primary)' };
  if (!item) return <span className={css} style={style}>@…</span>;
  if (item.state !== 'available') return <span className={css} style={style}>Unavailable reference</span>;
  const href = nativeChipHref(kind, id, item);
  if (kind === 'document' && href) return <Link className={`${css} gap-1`} style={style} href={href}>
    <FileText size={13} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />{item.label}</Link>;
  if (href) return <Link className={css} style={style} href={href}>@{item.label}</Link>;
  return <span className={css} style={style}>
    <button type="button" onClick={e => setAnchor(e.currentTarget.getBoundingClientRect())}>@{item.label}</button>
    {item.group === 'Agents' && <button type="button" className="ml-1 text-xs opacity-70"
      title="Open a conversation to request work" onClick={() => { void openDmWith(id); }}>Request</button>}
    {anchor && createPortal(<UserProfileCard userId={id} anchorRect={anchor} onClose={() => setAnchor(null)} />, document.body)}
  </span>;
}
