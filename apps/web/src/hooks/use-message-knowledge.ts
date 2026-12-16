'use client';

// The green dot's data for one chat (170), shared by the channel and its
// threads: which of the messages shown were captured as Knowledge
// (lib/knowledge-dot.ts). One read, checked for the viewer by the server: the
// messages shown (in batches of KNOWLEDGE_IDS_PER_READ) that are the source of
// a page they can open. Capture receipts are never read here; the server
// checks them and lists their pages as sources.
//
// The chat's room hears a notice when a page is saved, changed or removed
// ('knowledge:created' | 'knowledge:updated' | 'knowledge:deleted': page id,
// chat id and message id only). A notice about this chat reads the sources
// again; a removed page's dot goes at once. Notices from other chats are
// ignored.

import { useCallback, useEffect, useMemo, useRef } from 'react';
import useSWR, { mutate as swrMutate } from 'swr';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import {
  knowledgeIdBatches,
  knowledgeMarksByMessage,
  knowledgeSourcesBase,
  knowledgeSourcesUrl,
  noticeConcernsChat,
  withoutKnowledgePage,
  type KnowledgeMark,
  type KnowledgeSource,
} from '@/lib/knowledge-dot';

async function readBatch(url: string): Promise<KnowledgeSource[]> {
  const res = await api.get(url);
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return Array.isArray(data?.sources) ? data.sources as KnowledgeSource[] : [];
}

/** The SWR key for the messages shown: the chat's sources path, then their ids. */
export function messageKnowledgeKey(spaceId: string, messageIds: readonly string[]): string {
  return knowledgeSourcesUrl(spaceId, [...new Set(messageIds)].sort());
}

export function useMessageKnowledge(spaceId: string | null | undefined, messageIds: readonly string[]): {
  marks: Record<string, KnowledgeMark>;
  /** Reads the sources again now, e.g. after this person's own Save to Knowledge. */
  refresh: () => void;
} {
  const batches = useMemo(() => knowledgeIdBatches(messageIds), [messageIds]);
  const key = spaceId && batches.length > 0 ? messageKnowledgeKey(spaceId, batches.flat()) : null;
  const { data: sources } = useSWR(
    key,
    async () => {
      if (!spaceId) return [];
      const read = await Promise.all(batches.map((ids) => readBatch(knowledgeSourcesUrl(spaceId, ids))));
      return read.flat();
    },
    { refreshInterval: 30000, keepPreviousData: true },
  );

  const base = spaceId ? knowledgeSourcesBase(spaceId) : null;
  const isThisChat = useCallback((cacheKey: unknown) => typeof cacheKey === 'string' && base !== null && cacheKey.startsWith(`${base}?`), [base]);
  const refresh = useCallback(() => { if (base) void swrMutate(isThisChat); }, [base, isThisChat]);

  const shown = useRef<ReadonlySet<string>>(new Set());
  shown.current = useMemo(() => new Set(batches.flat()), [batches]);

  useEffect(() => {
    if (!spaceId) return;
    let token: string | null = null;
    try { token = localStorage.getItem('deft-access-token'); } catch { token = null; }
    if (!token) return;
    const socket = getSocket(token);
    const onChanged = (notice: unknown) => {
      if (noticeConcernsChat(notice, spaceId, shown.current)) void swrMutate(isThisChat);
    };
    const onDeleted = (notice: unknown) => {
      if (!noticeConcernsChat(notice, spaceId, shown.current)) return;
      void swrMutate(isThisChat, (current: KnowledgeSource[] | undefined) => withoutKnowledgePage(current, notice.id), { revalidate: true });
    };
    socket.on('knowledge:created', onChanged);
    socket.on('knowledge:updated', onChanged);
    socket.on('knowledge:deleted', onDeleted);
    return () => {
      socket.off('knowledge:created', onChanged);
      socket.off('knowledge:updated', onChanged);
      socket.off('knowledge:deleted', onDeleted);
    };
  }, [spaceId, isThisChat]);

  const marks = useMemo(() => knowledgeMarksByMessage(key ? sources : []), [key, sources]);
  return { marks, refresh };
}
