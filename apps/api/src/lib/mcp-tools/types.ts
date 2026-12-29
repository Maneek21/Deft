/**
 * Shared types for Phase 3 MCP tool handlers.
 *
 * ToolContext is what every tool receives after the bearer is resolved. It is
 * explicitly scoped to the one employee authenticated by that credential;
 * model-authored arguments never select identity.
 *
 * ToolResult matches the MCP streamable-http tool-result shape: a list of
 * content blocks. Phase 3 only emits text blocks. Tool-level errors are
 * signaled by `isError: true` with the error message inside content[0].text —
 * this is the MCP convention for errors that the LLM should see rather than
 * the HTTP layer catching.
 */

import type { DeftyAudience } from '../defty-audience.js';

export type TrustLevel = 'conservative' | 'standard' | 'autonomous';

export type ToolContext = {
  org_id: string;
  employee_id: string;
  employee_slug: string;
  trust_level: TrustLevel;
  /** Exact first-class MCP credential identity. Legacy employee hashes omit it. */
  token_id?: string;
  /** Exact scopes captured from the first-class credential. */
  scopes?: string[];
  channel_event_id?: string;
  /** True when channel_event_id was inferred from the write target rather than named or bound to an active run. */
  channel_event_inferred?: boolean;
  runtime_request_key?: string;
  /** Set by the server only. A stopped caller can read its stored answer but cannot start a write. */
  replayOnly?: string;
  /** The request the connection says the call is for (room-reads.ts REQUEST_HEADER). */
  named_event_id?: string;
  /** A member's own Claude or Codex (personal-access.ts). Set from the credential. */
  personal_agent?: boolean;
  /** Who reads the answer of the request being worked on (room-reads.ts). Absent outside any request, except for a personal agent. */
  room?: RoomReads;
};

/** Where a request came from: its room, or without one the document of its comment or its task. */
export type RequestPlace = Readonly<{ space_id: string | null; document_id?: string | null; task_id?: string | null }>;

export type RoomReads = Readonly<{
  /** The verified request, when unambiguous. Never taken directly from a header. */
  request?: { id: string; space_id: string | null; message_id: string | null; task_id: string | null; document_id: string | null; actor_user_id: string | null };
  /** Every request in hand the call may be for: `request` alone when it is unambiguous. */
  requests?: readonly RequestPlace[];
  requesterIds?: string[];
  /** Those of them who asked the agent themselves, so whose work it gives. Whoever wrote a message a trigger passed on did not. */
  askedBy?: string[];
  /** Only work that a trigger started is in hand: nobody waits for an answer in one place. */
  unasked?: boolean;
  /** Set for a member's personal agent: its owner is one of the readers, always. */
  personal?: { userId: string; ownerId: string | null };
  /** Every read is held to these readers. */
  audience: DeftyAudience;
  /**
   * Which lookups that cannot be held row by row still run: all of them when only the agent and
   * its owner read, those every member of the workspace may make when no guest reads, else none.
   */
  lookups: 'all' | 'members' | 'none';
}>;

export type ToolTextContent = { type: 'text'; text: string };

export type ToolResult = {
  content: ToolTextContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

/** Convenience wrapper: build a text-only tool result. */
export function textResult(payload: unknown, isError = false): ToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return { content: [{ type: 'text', text }], isError };
}

/** Convenience wrapper: build an error tool result. */
export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
