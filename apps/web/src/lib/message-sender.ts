/** What kind of sender wrote a message, as the server says (`users.kind`). */
export type SenderKind = 'human' | 'agent' | 'system';

export type MessageSender = {
  /** `system` is a channel webhook: an outside tool, neither a person nor an agent. */
  kind: SenderKind;
  isDefty: boolean;
  /** Defty or a connected agent: carries the word Agent and has no online dot. */
  isAgent: boolean;
};

/**
 * Who wrote `message`: by the kind the server sends with it and Defty's user
 * id (`org.defty_user_id`), never by a name, which anyone can take. A message
 * without a kind (an answer from before every message had one) is an agent's
 * only when the server marked it as an agent's reply.
 */
export function messageSender(
  message: { user_id: string; user_kind?: SenderKind | null; metadata?: unknown },
  deftyUserId: string | null | undefined,
): MessageSender {
  const isDefty = Boolean(deftyUserId) && message.user_id === deftyUserId;
  const replied = (message.metadata as { is_agent_reply?: unknown } | null | undefined)?.is_agent_reply === true;
  const kind = isDefty ? 'agent' : message.user_kind ?? (replied ? 'agent' : 'human');
  return { kind, isDefty, isAgent: kind === 'agent' };
}
