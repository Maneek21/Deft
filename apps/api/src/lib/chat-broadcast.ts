// Red-first stub: broadcasts do not reach "Mentions only" yet (as on master).
export async function broadcastMentionRecipients(
  _orgId: string, _spaceId: string, _senderId: string, _content: string,
  _statusOf?: (orgId: string, userId: string) => string,
): Promise<Set<string>> {
  return new Set();
}
