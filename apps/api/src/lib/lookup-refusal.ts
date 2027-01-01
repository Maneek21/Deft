import { SHARED_CONVERSATION_READ_UNAVAILABLE } from './defty-audience.js';

/** The code of a lookup that the agent's settings, its limit for the day or the person's role do not allow. */
export const AGENT_TOOL_REFUSED = 'AGENT_TOOL_REFUSED';

/** The code of a lookup asked with a status or priority that does not exist: nothing was looked up. */
export const INVALID_FILTER = 'INVALID_FILTER';

const REFUSALS = new Set<unknown>([
  AGENT_TOOL_REFUSED, INVALID_FILTER, 'NOT_AVAILABLE_TO_GUESTS', 'AGENT_OWN_MENTIONS', 'TOOL_RETIRED', 'MCP_TOOL_UNAVAILABLE', 'MCP_TOOL_REQUIRES_APPROVAL', 'ORG_MEMORY_NOT_ALLOWED', SHARED_CONVERSATION_READ_UNAVAILABLE,
]);

/** The words of a lookup that was not allowed. One that found nothing is an answer. */
export function refusedLookup(result: unknown): string | null {
  const { error, code } = (result ?? {}) as { error?: unknown; code?: unknown };
  return typeof error === 'string' && REFUSALS.has(code) ? error : null;
}
