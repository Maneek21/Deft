'use client';

import { useMemo } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { agentStatesByUser, type AgentStateFacts, type AgentStateLabel } from '@/lib/agent-state';

const NONE: ReadonlyMap<string, AgentStateLabel> = new Map();
const REFRESH_MS = 60_000;

/**
 * Which connected agents are paused, stopped or over budget, by user id. The
 * server lists only agents this person may see. Nothing is read until `wanted`
 * (a connected agent is on the screen), and one read serves every caller. If the
 * first read fails, nothing is said rather than something guessed.
 */
export function useAgentStates(wanted: boolean): ReadonlyMap<string, AgentStateLabel> {
  const { sessionCacheScope } = useAuth();
  const { data } = useSWR(
    wanted && sessionCacheScope ? ['agent-states', sessionCacheScope] : null,
    async () => {
      const response = await api.get('/api/agent-employees');
      if (!response.ok) throw new Error(`agent states: ${response.status}`);
      return await response.json() as Array<AgentStateFacts & { user_id: string }>;
    },
    { refreshInterval: REFRESH_MS, dedupingInterval: 10_000, shouldRetryOnError: false },
  );
  return useMemo(() => (Array.isArray(data) ? agentStatesByUser(data) : NONE), [data]);
}
