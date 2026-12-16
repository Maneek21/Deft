/**
 * What the key buttons on an agent's Developer page say (settings/agent-employees/[id]/developer).
 *
 * An agent's runtime reaches Deft with two keys: the MCP key (shown as "Bearer token") and the channel key. A key the
 * agent has never used is only made: the button says what it does for a first connection. A key it has used is
 * replaced, and the one its runtime holds stops working at once, so the page asks first.
 *
 * "Used" is read from what the page already receives (GET /api/agent-employees/:id/developer):
 * - the MCP key: the agent has called a tool (`employee.last_mcp_call_at`) or sent a heartbeat (`last_heartbeat_at`);
 * - the channel key: the channel has a connection (`channel.connection`, made when the runtime first connects) or its
 *   key has been used (`channel.token.last_used_at`).
 */
export type AgentKey = 'mcp' | 'channel';

export type AgentKeyFacts = {
  employee: { last_mcp_call_at?: string | null; last_heartbeat_at?: string | null };
  channel?: { connection?: unknown; token?: { last_used_at?: string | null } | null } | null;
};

/** Whether the agent has connected with this key (or the one before it): replacing it cuts that connection off. */
export function agentKeyUsed(key: AgentKey, facts: AgentKeyFacts): boolean {
  if (key === 'mcp') return Boolean(facts.employee.last_mcp_call_at || facts.employee.last_heartbeat_at);
  return Boolean(facts.channel?.connection || facts.channel?.token?.last_used_at);
}

/** The button's words: what it does for a first connection, or "Regenerate" once the agent has connected. */
export function newKeyLabel(key: AgentKey, facts: AgentKeyFacts): string {
  if (agentKeyUsed(key, facts)) return 'Regenerate';
  return key === 'mcp' ? 'Create connection key' : 'Create channel key';
}

/** What the page asks before it replaces a key the agent has used. */
export function newKeyConfirmation(key: AgentKey, name: string): { title: string; message: string; confirmLabel: string } {
  return key === 'mcp'
    ? {
      title: 'Make a new connection key?',
      message: `The key ${name} connects with now stops working at once. ${name} can’t reach Deft until its runtime has the new key.`,
      confirmLabel: 'Make new key',
    }
    : {
      title: 'Make a new channel key?',
      message: `The channel key ${name} uses now stops working at once. ${name} gets no new work until its runtime has the new key.`,
      confirmLabel: 'Make new key',
    };
}
