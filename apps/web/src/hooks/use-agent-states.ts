'use client';

import { useMemo } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { ownAgentKind, setupCodeNote, type AgentContact } from '@/lib/agent-bridge-setup';
import { othersPersonalAgentNote, type PersonalAgentFacts } from '@/lib/agent-management';
import { read } from '@/lib/settings-request';
import { agentStatesByUser, type AgentStateFacts, type AgentStates } from '@/lib/agent-state';

const NONE: AgentStates = new Map();
const REFRESH_MS = 60_000;

type AgentRow = AgentStateFacts & PersonalAgentFacts & { id?: unknown; user_id: string };

/**
 * The connected agents this person may see (the server lists only those; a
 * guest, the agents they share a space with). Nothing is read until `wanted`
 * (a connected agent is on the screen), and one read serves every caller.
 */
function useAgentRows(wanted: boolean): { rows: AgentRow[] | undefined; failed: boolean } {
  const { sessionCacheScope } = useAuth();
  const { data, error } = useSWR(
    wanted && sessionCacheScope ? ['agent-states', sessionCacheScope] : null,
    async () => {
      const response = await api.get('/api/agent-employees');
      if (!response.ok) throw new Error(`agent states: ${response.status}`);
      return await response.json() as AgentRow[];
    },
    { refreshInterval: REFRESH_MS, dedupingInterval: 10_000, shouldRetryOnError: false },
  );
  return { rows: Array.isArray(data) ? data : undefined, failed: error !== undefined };
}

/**
 * Which connected agents are paused, stopped or over budget, by user id. If the
 * first read fails, nothing is said rather than something guessed.
 */
export function useAgentStates(wanted: boolean): AgentStates {
  // The badges keep what the last good read said, as before.
  const data = useAgentRows(wanted).rows;
  return useMemo(() => (data ? agentStatesByUser(data) : NONE), [data]);
}

/**
 * What to say of each personal agent that is someone else's, by the agent's user id, from the same read (see
 * othersPersonalAgentNote). Empty until it has loaded: the API's own answer is shown then.
 */
export function useOthersPersonalAgents(wanted: boolean): ReadonlyMap<string, string> {
  const viewerId = useAuth().user?.id;
  const { rows: data } = useAgentRows(wanted);
  return useMemo(() => {
    const notes = new Map<string, string>();
    for (const row of data ?? []) {
      const note = othersPersonalAgentNote(row, viewerId);
      if (note) notes.set(row.user_id, note);
    }
    return notes;
  }, [data, viewerId]);
}

/**
 * setupCodeNote for a page that has read just the agent. That answer does not say how the agent is connected, so for
 * a Claude Code or Codex that has called Deft its Developer answer is read too. If that fails, the note is shown.
 */
export function useSetupCodeNote(agent: (AgentContact & { id: string }) | null): string | null {
  const { sessionCacheScope } = useAuth();
  const unsure = agent !== null && ownAgentKind(agent.runtime_kind) !== null && Boolean(agent.last_mcp_call_at);
  const { data, error } = useSWR(
    unsure && sessionCacheScope ? ['agent-channel-seen', sessionCacheScope, agent.id] : null,
    async () => {
      const answer = await read<{ channel?: { connection?: { last_seen_at?: string | null } | null } }>(api.get(`/api/agent-employees/${agent!.id}/developer`));
      if (!answer.ok) throw new Error(answer.reason);
      return { channel_last_seen_at: answer.data.channel?.connection?.last_seen_at ?? null };
    },
    { shouldRetryOnError: false },
  );
  if (!agent || (unsure && !data && !error)) return null;
  return setupCodeNote(data ? { ...agent, ...data } : { runtime_kind: agent.runtime_kind, can_have_schedules: agent.can_have_schedules });
}

/**
 * Each visible agent's user id, by agent employee id, from the same read; null
 * until it has loaded, and while the last read failed (also a refresh after a
 * good read), so nothing is placed by a guess (lib/approval-place.ts).
 */
export function useAgentUserIds(wanted: boolean): ReadonlyMap<string, string> | null {
  const { rows: data, failed } = useAgentRows(wanted);
  return useMemo(() => {
    if (!data || failed) return null;
    const map = new Map<string, string>();
    for (const row of data) {
      if (typeof row.id === 'string' && row.id && typeof row.user_id === 'string' && row.user_id) map.set(row.id, row.user_id);
    }
    return map;
  }, [data, failed]);
}
