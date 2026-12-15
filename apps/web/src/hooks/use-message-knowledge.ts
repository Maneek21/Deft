'use client';

// The green dot's data for one chat (170), shared by the channel and its
// threads: which messages were captured as Knowledge (lib/knowledge-dot.ts).
// Two reads, both checked for the viewer by the server: the messages that are
// the source of a page they can open, and the capture receipts (converted work
// intents). A page saved from this chat ('knowledge:created', sent to the
// chat's room) refreshes the first at once, so Save to Knowledge shows its dot
// without a reload.

import { useCallback, useEffect, useMemo } from 'react';
import useSWR, { mutate as swrMutate } from 'swr';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { knowledgeMarksByMessage, type KnowledgeMark, type KnowledgeReceipt, type KnowledgeSource } from '@/lib/knowledge-dot';

export const knowledgeSourcesKey = (spaceId: string) => `/api/spaces/${encodeURIComponent(spaceId)}/knowledge/sources`;
export const workIntentReceiptsKey = (spaceId: string) => `/api/work-intents?space_id=${spaceId}&limit=100`;

async function readSources(url: string): Promise<KnowledgeSource[]> {
  const res = await api.get(url);
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return Array.isArray(data?.sources) ? data.sources as KnowledgeSource[] : [];
}

async function readReceipts(url: string): Promise<KnowledgeReceipt[]> {
  const res = await api.get(url);
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  const list = Array.isArray(data?.intents) ? data.intents as KnowledgeReceipt[] : [];
  return list.filter((intent) => intent.source_message_id && intent.status !== 'proposed');
}

export function useMessageKnowledge(spaceId: string | null | undefined): {
  marks: Record<string, KnowledgeMark>;
  /** Reads the sources again now, e.g. after this person's own Save to Knowledge. */
  refresh: () => void;
  /** Reads the capture receipts again, e.g. after an approval changed one. */
  refreshReceipts: () => void;
} {
  const sourcesKey = spaceId ? knowledgeSourcesKey(spaceId) : null;
  const receiptsKey = spaceId ? workIntentReceiptsKey(spaceId) : null;
  const { data: sources } = useSWR(sourcesKey, readSources, { refreshInterval: 30000, fallbackData: [] });
  const { data: receipts } = useSWR(receiptsKey, readReceipts, { refreshInterval: 10000, fallbackData: [] });

  const refresh = useCallback(() => { if (sourcesKey) void swrMutate(sourcesKey); }, [sourcesKey]);
  const refreshReceipts = useCallback(() => { if (receiptsKey) void swrMutate(receiptsKey); }, [receiptsKey]);

  useEffect(() => {
    if (!sourcesKey) return;
    let token: string | null = null;
    try { token = localStorage.getItem('deft-access-token'); } catch { token = null; }
    if (!token) return;
    const socket = getSocket(token);
    const onCreated = () => { void swrMutate(sourcesKey); };
    socket.on('knowledge:created', onCreated);
    return () => { socket.off('knowledge:created', onCreated); };
  }, [sourcesKey]);

  const marks = useMemo(() => knowledgeMarksByMessage(sources, receipts), [sources, receipts]);
  return { marks, refresh, refreshReceipts };
}
