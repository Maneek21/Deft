/**
 * What the key buttons on an agent's Developer page say (settings/agent-employees/[id]/developer).
 *
 * An agent's runtime reaches Deft with two keys: the MCP key (shown as "Bearer token") and the channel key. A key the
 * agent has never used is only made: the button says what it does for a first connection. A key it has used is
 * replaced, and the one its runtime holds stops working at once, so the page asks first.
 *
 * "Used" is read from what the page already receives (GET /api/agent-employees/:id/developer):
 * - the MCP key: the agent has called Deft over MCP (`employee.last_mcp_call_at`, written by MCP discovery). Not
 *   `last_heartbeat_at`: Deft's own heartbeat worker writes that when it claims a window, so it says nothing about
 *   the agent's runtime;
 * - the channel key: the channel has a connection (`channel.connection`, made when the runtime first connects) or its
 *   key has been used (`channel.token.last_used_at`).
 * A key made on this page during this visit counts as used too (`issued`): somebody may already hold it, though the
 * page's facts are from before it was made.
 *
 * A setup code (@claude and @codex) is both keys in one line, so it counts as used when either is.
 */
export type AgentKey = 'mcp' | 'channel' | 'setup';

export type AgentKeyFacts = {
  employee: { last_mcp_call_at?: string | null; last_heartbeat_at?: string | null };
  channel?: { connection?: unknown; token?: { last_used_at?: string | null } | null } | null;
};

/** Whether the agent has connected with this key (or the one before it): replacing it cuts that connection off. */
export function agentKeyUsed(key: AgentKey, facts: AgentKeyFacts, issued = false): boolean {
  if (issued) return true;
  if (key === 'setup') return agentKeyUsed('mcp', facts) || agentKeyUsed('channel', facts);
  if (key === 'mcp') return Boolean(facts.employee.last_mcp_call_at);
  return Boolean(facts.channel?.connection || facts.channel?.token?.last_used_at);
}

/** The button's words: what it does for a first connection, or "Regenerate" once the agent has connected. */
export function newKeyLabel(key: AgentKey, facts: AgentKeyFacts, issued = false): string {
  if (key === 'setup') return agentKeyUsed(key, facts, issued) ? 'Make a new setup code' : 'Make setup code';
  if (agentKeyUsed(key, facts, issued)) return 'Regenerate';
  return key === 'mcp' ? 'Create connection key' : 'Create channel key';
}

/** What the page asks before it replaces a key the agent has used. */
export function newKeyConfirmation(key: AgentKey, name: string): { title: string; message: string; confirmLabel: string } {
  if (key === 'setup') {
    return {
      title: 'Make a new setup code?',
      message: `The code ${name} uses now stops working at once. ${name} answers again after you start it on your computer with the new code.`,
      confirmLabel: 'Make new code',
    };
  }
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
