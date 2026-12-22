import { programDisplay, type AgentEmployeeHealth } from './agent-employee-status';

export type AgentStateLabel = NonNullable<ReturnType<typeof programDisplay>>[0];

export type AgentStateFacts = Pick<AgentEmployeeHealth, 'program_status' | 'program_access'> & {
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
  if (agent.program_status) {
    const label = programDisplay(agent)?.[0];
    return label && label !== 'Online' ? label : null;
  }
  if (agent.unhealthy) return 'Stopped';
  if (agent.is_active === false) return 'Paused';
  if (typeof agent.daily_budget_cents === 'number' && typeof agent.daily_cost_cents === 'number'
    && agent.daily_cost_cents >= agent.daily_budget_cents) return 'Over budget';
  return null;
}

/** What is known of each agent, by its user id: its state, or null when it can work. An agent nothing is known of is not here. */
export type AgentStates = ReadonlyMap<string, AgentStateLabel | null>;

export function agentStatesByUser(agents: ReadonlyArray<AgentStateFacts & { user_id: string }>): Map<string, AgentStateLabel | null> {
  const states = new Map<string, AgentStateLabel | null>();
  for (const agent of agents) {
    const state = agentStateLabel(agent);
    if (state || agent.is_active === true) states.set(agent.user_id, state);
  }
  return states;
}

/** The state from the agents' own list, which is read again and again; `older` facts count only for an agent it does not say. */
export function currentAgentState(states: AgentStates, userId: string, older: AgentStateFacts): AgentStateLabel | null {
  const known = states.get(userId);
  return known === undefined ? agentStateLabel(older) : known;
}
