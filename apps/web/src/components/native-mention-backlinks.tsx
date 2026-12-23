'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { nativeMentionKey, nativeMentionRef, type NativeMentionKind } from '@deft/shared/native-mentions';
import { api } from '@/lib/api';
import { nativeMentionSessionKey } from '@/lib/native-mentions';
import { getSocket } from '@/lib/socket';
import { groupReloads, refreshWhileVisible } from '@/lib/visible-refresh';

const REFRESH_MS = 60_000;
/** Sent to whoever may read a text when what it names changes (apps/api/src/lib/native-mentions.ts), with the keys of that. */
const REFERENCES_CHANGED = 'native-mention:changed';
/** The task events that can add or remove a mention. The clock finds what no event tells of, as a deleted message. */
const MENTION_EVENTS = ['task:created', 'task:description_changed', 'task:deleted'] as const;
/** A description saves itself while someone types, so its events reload the list at most this often. */
const EVENT_REFRESH_MS = 10_000;
/** An event reaches every open tab at the same moment: each waits a random time up to this before it reloads. */
const EVENT_SPREAD_MS = 1_500;

export function NativeMentionBacklinks({ kind, id }: { kind: NativeMentionKind; id: string }) {
  const [state, setState] = useState<{ key: string; items: Array<{ href: string; label: string }>; limited: boolean; error?: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    // The number of the newest question and of the newest answer: a slow older answer or error never replaces a newer one.
    let asked = 0;
    let answered = 0;
    const update = async () => {
      const key = nativeMentionSessionKey();
      const turn = ++asked;
      const show = (next: { items: Array<{ href: string; label: string }>; limited: boolean; error?: boolean }) => {
        if (!live || key !== nativeMentionSessionKey() || turn < answered) return;
        answered = turn;
        setState({ key, ...next });
      };
      try {
        const response = await api.post('/api/native-mentions/backlinks', { ref: nativeMentionRef(kind, id) });
        if (!response.ok) throw new Error('References unavailable');
        const data = await response.json();
        show({ items: data.backlinks, limited: data.limited });
      } catch {
        show({ items: [], limited: false, error: true });
      }
    };
    void update();
    const clock = refreshWhileVisible(() => { void update(); }, REFRESH_MS);
    const events = groupReloads(clock.now, EVENT_REFRESH_MS, EVENT_SPREAD_MS);
    const token = localStorage.getItem('deft-access-token');
    const socket = token ? getSocket(token) : null;
    for (const event of MENTION_EVENTS) socket?.on(event, events.ask);
    const own = nativeMentionKey(nativeMentionRef(kind, id));
    const onReferences = (change?: { keys?: unknown }) => { if (Array.isArray(change?.keys) && change.keys.includes(own)) events.ask(); };
    socket?.on(REFERENCES_CHANGED, onReferences);
    return () => {
      live = false;
      clock.stop();
      events.stop();
      for (const event of MENTION_EVENTS) socket?.off(event, events.ask);
      socket?.off(REFERENCES_CHANGED, onReferences);
    };
  }, [kind, id]);
  if (!state || state.key !== nativeMentionSessionKey()) return null;
  if (state.error) return <p role="status" className="mt-3 text-xs">References could not be loaded. Try again shortly.</p>;
  if (!state.items.length) return null;
  return <section className="mt-4 border-t pt-3" style={{ borderColor: 'var(--border-default)' }}>
    <h3 className="mb-2 text-xs font-medium">Mentioned in · {state.items.length}{state.limited ? '+' : ''}</h3>
    {state.items.map((item, i) => <Link key={item.href + i} href={item.href}
      className="block truncate py-1 text-sm hover:underline">{item.label}</Link>)}
  </section>;
}
