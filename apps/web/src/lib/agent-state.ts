/** Why a connected agent is not working on its own right now, in the words shown beside its name. */
export type AgentStateLabel = 'Paused' | 'Stopped' | 'Over budget';

export type AgentStateFacts = {
  /** False while someone has paused the agent. */
  is_active?: boolean | null;
  /** True once Deft has stopped the agent after repeated errors. */
  unhealthy?: boolean | null;
  daily_cost_cents?: number | null;
  daily_budget_cents?: number | null;
};

/**
 * The agent's state in words, or null when it can work. Stopped comes first,
 * as on the agents page: resuming a stopped agent does not start it. Over
 * budget is the server's own rule (today's cost has reached the daily budget).
 */
export function agentStateLabel(agent: AgentStateFacts): AgentStateLabel | null {
  if (agent.unhealthy) return 'Stopped';
  if (agent.is_active === false) return 'Paused';
  if (typeof agent.daily_budget_cents === 'number' && typeof agent.daily_cost_cents === 'number'
    && agent.daily_cost_cents >= agent.daily_budget_cents) return 'Over budget';
  return null;
}

/** The state of each agent that has one, by the agent's user id. */
export function agentStatesByUser(agents: ReadonlyArray<AgentStateFacts & { user_id: string }>): Map<string, AgentStateLabel> {
  const states = new Map<string, AgentStateLabel>();
  for (const agent of agents) {
    const state = agentStateLabel(agent);
    if (state) states.set(agent.user_id, state);
  }
  return states;
}
