/**
 * An agent this person may not use: whom to ask, in the words the server sends
 * with the member. Undefined for a person, and for an agent they may use.
 */
export function askForAccess(member: { agent_can_invoke?: boolean; agent_ask_for_access?: string | null } | undefined): string | undefined {
  return member?.agent_can_invoke === false ? member.agent_ask_for_access || 'Ask an admin for access' : undefined;
}

export function personFieldOption(member: { name: string; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }) {
  const hint = askForAccess(member);
  return { disabled: Boolean(hint), label: hint ? `${member.name} · ${hint}` : member.name };
}

/** The line that comes back to the sender alone when what they sent names an agent they may not use. */
export function agentAccessNotice(answer: unknown): string | null {
  const line = (answer as { agent_access_notice?: unknown } | null)?.agent_access_notice;
  return typeof line === 'string' && line ? line : null;
}
