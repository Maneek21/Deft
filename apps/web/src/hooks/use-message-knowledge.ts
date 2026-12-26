'use client';

// The green dot's data for one chat (170), shared by the channel and its
// threads: which of the messages shown were captured as Knowledge
// (lib/knowledge-dot.ts). One read, checked for the viewer by the server: the
// messages shown (in batches of KNOWLEDGE_IDS_PER_READ) that are the source of
// a page they can open. Capture receipts are never read here; the server
// checks them and lists their pages as sources.
//
// Each message read from the server is asked about once, when it is first
// shown. One that arrives live, or that this person just sent, is not: the
// next read of all of them includes it (lib/knowledge-dot-reads.ts).
//
// The chat's room hears a notice when a page is saved, changed or removed
// ('knowledge:created' | 'knowledge:updated' | 'knowledge:deleted': page id,
// chat id and message id only). A notice about this chat reads the sources
// again; a removed page's dot goes at once. Notices from other chats are
// ignored. Not every way of making a page sends one, so all are also read
// again on a timer (rarely while connected, and never in a hidden tab) and when
// the person comes back to the window.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import {
  knowledgeMarksByMessage,
  knowledgeSourcesUrl,
  noticeConcernsChat,
  sameKnowledgeMarks,
  type KnowledgeChangeNotice,
  type KnowledgeMark,
  type KnowledgeSource,
} from '@/lib/knowledge-dot';
import { KnowledgeDotReads } from '@/lib/knowledge-dot-reads';

const CONNECTED_REFRESH_MS = 120_000;
const REFRESH_MS = 30_000;
/** Coming back to the window reads them again, unless they were read this recently. */
const FOCUS_REFRESH_MS = 15_000;

type Marks = Record<string, KnowledgeMark>;
const NO_MARKS: Marks = {};
const NOTHING_HELD: { spaceId: string | null; marks: Marks } = { spaceId: null, marks: NO_MARKS };

/** The channel and its open thread each read their own messages; a change made in one is read in both. */
const openChats = new Map<string, Set<() => void>>();

async function readSources(spaceId: string, ids: string[]): Promise<KnowledgeSource[] | null> {
  const res = await api.get(knowledgeSourcesUrl(spaceId, ids));
  // Not this person's to read (any more): no dots. Any other refusal says nothing about them.
  if (res.status === 403 || res.status === 404) return [];
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  // Not a list of sources: it says nothing about them either.
  const sources: unknown = data?.sources;
  return Array.isArray(sources) && sources.every((source) => typeof source?.message_id === 'string') ? sources as KnowledgeSource[] : null;
}

export function useMessageKnowledge(spaceId: string | null | undefined, messageIds: readonly string[]): {
  marks: Marks;
  /** Reads the sources again now, e.g. after this person's own Save to Knowledge. */
  refresh: () => void;
  /** This person's own message was just accepted by the server. Call before it is shown. */
  sent: (messageId: string) => void;
} {
  const [held, setHeld] = useState(NOTHING_HELD);
  const reads = useRef<KnowledgeDotReads | null>(null);
  const shown = useRef<ReadonlySet<string>>(new Set());

  useEffect(() => {
    // Another chat, or this one opened again: its marks are read afresh.
    setHeld(NOTHING_HELD);
    if (!spaceId) return;
    const dots = new KnowledgeDotReads((ids) => readSources(spaceId, ids), (sources) => {
      setHeld((before) => ({ spaceId, marks: sameKnowledgeMarks(before.spaceId === spaceId ? before.marks : NO_MARKS, knowledgeMarksByMessage(sources)) }));
    });
    reads.current = dots;
    let token: string | null = null;
    try { token = localStorage.getItem('deft-access-token'); } catch { token = null; }
    const socket = token ? getSocket(token) : null;

    let readAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      // A hidden tab waits until it is shown, and then reads if it is due.
      if (document.visibilityState === 'hidden') return;
      const every = socket?.connected && !dots.missed ? CONNECTED_REFRESH_MS : REFRESH_MS;
      timer = setTimeout(refreshNow, Math.max(0, readAt + every - Date.now()));
    };
    const refreshNow = () => {
      readAt = Date.now();
      dots.refresh();
      wait();
    };
    // Checked again each REFRESH_MS at the latest, so a read that failed is not left for the longer wait.
    const check = setInterval(() => { if (dots.missed) wait(); }, REFRESH_MS);
    const onMessage = (message: { id?: unknown; space_id?: unknown } | null) => {
      if (message && message.space_id === spaceId && typeof message.id === 'string') dots.arrived(message.id);
    };
    const onChanged = (notice: unknown) => {
      const about = (notice as Partial<KnowledgeChangeNotice> | null)?.source_message_id;
      if (typeof about === 'string') dots.notice(about);
      if (noticeConcernsChat(notice, spaceId, shown.current)) refreshNow();
    };
    const onDeleted = (notice: unknown) => {
      if (!noticeConcernsChat(notice, spaceId, shown.current)) return;
      dots.dropPage(notice.id);
      refreshNow();
    };
    // Notices sent while the connection was down were not heard.
    const onConnect = () => { readAt = 0; wait(); };
    const onReturn = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - readAt > FOCUS_REFRESH_MS) refreshNow();
      else wait();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    if (socket) {
      socket.on('connect', onConnect);
      socket.on('disconnect', wait);
      socket.on('message:new', onMessage);
      socket.on('knowledge:created', onChanged);
      socket.on('knowledge:updated', onChanged);
      socket.on('knowledge:deleted', onDeleted);
    }
    const chats = openChats.get(spaceId) ?? new Set();
    openChats.set(spaceId, chats.add(refreshNow));
    wait();
    return () => {
      dots.close();
      if (reads.current === dots) reads.current = null;
      clearTimeout(timer);
      clearInterval(check);
      chats.delete(refreshNow);
      if (chats.size === 0) openChats.delete(spaceId);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      if (socket) {
        socket.off('connect', onConnect);
        socket.off('disconnect', wait);
        socket.off('message:new', onMessage);
        socket.off('knowledge:created', onChanged);
        socket.off('knowledge:updated', onChanged);
        socket.off('knowledge:deleted', onDeleted);
      }
    };
  }, [spaceId]);

  // After the effect above, which begins again with the chat.
  useEffect(() => {
    shown.current = new Set(messageIds);
    reads.current?.show(messageIds);
  }, [spaceId, messageIds]);

  const refresh = useCallback(() => {
    for (const refreshNow of [...(spaceId ? openChats.get(spaceId) ?? [] : [])]) refreshNow();
  }, [spaceId]);

  const sent = useCallback((messageId: string) => { reads.current?.arrived(messageId); }, []);

  return { marks: held.spaceId === spaceId ? held.marks : NO_MARKS, refresh, sent };
}
