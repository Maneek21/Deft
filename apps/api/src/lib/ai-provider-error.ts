/** A model provider answered, but not with a result. */
export class AiProviderError extends Error {
  constructor(readonly provider: string, readonly status: number, message: string) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/** A provider can accept a key but deny the operation or the chosen model. */
export function isAiKeyRefusal(provider: string, error: unknown): boolean {
  if (provider === 'ollama' || !(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (status !== 401 && status !== 403) return false;
  // OpenRouter also uses 403 for flagged input and quota limits.
  if (status === 403 && provider === 'openrouter') return false;
  // Both statuses can carry a restriction, as a machine code or plain text.
  const message = error.message.replace(/[_\s-]+/g, ' ');
  if (/\bmodel (?:not found|(?:is )?not allowed)|\bnot have access to (?:the )?model\b/i.test(message)) return false;
  return !/\b(?:missing|insufficient|required|not have|lacks?) (?:the )?(?:required )?(?:permissions?|scopes?)\b|\b(?:permissions?|scopes?) (?:error|denied|required)\b/i.test(message);
}
