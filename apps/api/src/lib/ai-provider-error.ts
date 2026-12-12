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
  if (status === 401) return true;
  // OpenRouter also uses 403 for flagged input and quota limits.
  if (status !== 403 || provider === 'openrouter') return false;
  if (/model_not_found|not have access to (?:the )?model/i.test(error.message)) return false;
  // Both machine codes (permission_error, insufficient_scope) and plain text.
  const message = error.message.replace(/[_-]/g, ' ');
  return !/\b(?:missing|insufficient|required|not have|lacks?) (?:the )?(?:permissions?|scopes?)\b|\b(?:permissions?|scopes?) (?:error|denied|required)\b/i.test(message);
}
