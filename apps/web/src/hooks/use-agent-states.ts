'use client';

import { useMemo } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { agentStatesByUser, type AgentStateFacts, type AgentStates } from '@/lib/agent-state';

const NONE: AgentStates = new Map();
const REFRESH_MS = 60_000;

type AgentRow = AgentStateFacts & { id?: unknown; user_id: string };

/**
 * The connected agents this person may see (the server lists only those; a
 * guest, the agents they share a space with). Nothing is read until `wanted`
 * (a connected agent is on the screen), and one read serves every caller.
 */
function useAgentRows(wanted: boolean): AgentRow[] | undefined {
  const { sessionCacheScope } = useAuth();
  const { data } = useSWR(
    wanted && sessionCacheScope ? ['agent-states', sessionCacheScope] : null,
    async () => {
      const response = await api.get('/api/agent-employees');
      if (!response.ok) throw new Error(`agent states: ${response.status}`);
      return await response.json() as AgentRow[];
    },
    { refreshInterval: REFRESH_MS, dedupingInterval: 10_000, shouldRetryOnError: false },
  );
  return Array.isArray(data) ? data : undefined;
}

/**
 * Which connected agents are paused, stopped or over budget, by user id. If the
 * first read fails, nothing is said rather than something guessed.
 */
export function useAgentStates(wanted: boolean): AgentStates {
  const data = useAgentRows(wanted);
  return useMemo(() => (data ? agentStatesByUser(data) : NONE), [data]);
}

/**
 * Each visible agent's user id, by agent employee id, from the same read; null
 * until it has loaded, and when it failed, so nothing is placed by a guess
 * (lib/approval-place.ts).
 */
export function useAgentUserIds(wanted: boolean): ReadonlyMap<string, string> | null {
  const data = useAgentRows(wanted);
  return useMemo(() => {
    if (!data) return null;
    const map = new Map<string, string>();
    for (const row of data) {
      if (typeof row.id === 'string' && row.id && typeof row.user_id === 'string' && row.user_id) map.set(row.id, row.user_id);
    }
    return map;
  }, [data]);
}
