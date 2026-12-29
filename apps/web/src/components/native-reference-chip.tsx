'use client';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { FileText } from 'lucide-react';
import { nativeMentionPlaceholder, nativeMentionRef, type NativeMentionKind } from '@deft/shared/native-mentions';
import { nativeMentionSessionKey, watchNativeReference, type NativeProjection, type NativeReferenceAnswer } from '@/lib/native-mentions';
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

const css = 'inline-flex items-center rounded px-1 text-[0.95em] font-medium';
const style = { background: 'var(--surface-container-high)', color: 'var(--text-primary)' };

/** A person or an agent, by name. "Request" opens a conversation with an agent, so only one this person may use offers it. */
export function NativeReferenceLabel({ item, onOpen, onRequest, children }: {
  item: NativeProjection; onOpen: (anchor: DOMRect) => void; onRequest: () => void; children?: ReactNode;
}) {
  return <span className={css} style={style}>
    <button type="button" onClick={e => onOpen(e.currentTarget.getBoundingClientRect())}>@{item.label}</button>
    {item.group === 'Agents' && !item.ask_for_access && <button type="button" className="ml-1 text-xs opacity-70"
      title="Open a conversation to request work" onClick={onRequest}>Request</button>}
    {children}
  </span>;
}

/** In place of what this person may not open, or what names nothing. */
export const UnavailableReference = () => <span className={css} style={style}>Unavailable reference</span>;

export function NativeReferenceChip({ kind, id }: { kind: NativeMentionKind; id: string }) {
  const ref = useMemo(() => nativeMentionRef(kind, id), [kind, id]);
  const [resolved, setResolved] = useState<NativeReferenceAnswer | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const { openDmWith } = useChatContext();
  const key = nativeMentionSessionKey();
  useEffect(() => watchNativeReference(ref, setResolved), [ref]);
  const item = resolved?.key === key ? resolved.item : null;
  if (!item) return <span className={css} style={style}>@…</span>;
  if (item.state !== 'available') return <UnavailableReference />;
  const href = nativeChipHref(kind, id, item);
  if (kind === 'document' && href) return <Link className={`${css} gap-1`} style={style} href={href}>
    <FileText size={13} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />{item.label}</Link>;
  if (href) return <Link className={css} style={style} href={href}>@{item.label}</Link>;
  return <NativeReferenceLabel item={item} onOpen={setAnchor} onRequest={() => { void openDmWith(id); }}>
    {anchor && createPortal(<UserProfileCard userId={id} anchorRect={anchor} onClose={() => setAnchor(null)} />, document.body)}
  </NativeReferenceLabel>;
}

/** The name alone, for a line that is itself a link: nothing to press, and the same answer to who may read it. In a quote someone who may not reads the general word. */
export function NativeReferenceName({ kind, id, quoted = false }: { kind: NativeMentionKind; id: string; quoted?: boolean }) {
  const ref = useMemo(() => nativeMentionRef(kind, id), [kind, id]);
  const [resolved, setResolved] = useState<NativeReferenceAnswer | null>(null);
  useEffect(() => watchNativeReference(ref, setResolved), [ref]);
  const item = resolved?.key === nativeMentionSessionKey() ? resolved.item : null;
  return <>{!item ? '@…' : item.state === 'available' ? `@${item.label}` : quoted ? nativeMentionPlaceholder(kind) : 'Unavailable reference'}</>;
}
