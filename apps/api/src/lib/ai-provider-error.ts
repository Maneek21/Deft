/** A model provider answered, but not with a result. */
export class AiProviderError extends Error {
  constructor(readonly provider: string, readonly status: number, message: string) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/**
 * Whether a failed model call means the provider refused the key itself, so
 * retrying cannot help and someone has to replace the key. Only 401 and 403
 * can mean that. Two kinds of 403 are about the request instead: OpenRouter
 * uses it for a flagged input or a key over its limit, and OpenAI for a model
 * the account may not use.
 */
export function isAiKeyRefusal(provider: string, error: unknown): boolean {
  if (provider === 'ollama' || !(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (status === 401) return true;
  return status === 403 && provider !== 'openrouter'
    && !/model_not_found|not have access to (?:the )?model/i.test(error.message);
}
