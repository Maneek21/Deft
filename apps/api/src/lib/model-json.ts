/**
 * The JSON object in a model's answer, whichever provider and model wrote it.
 * Asked for "JSON only", models still differ: some send the bare object, some
 * wrap it in a ``` fence, some add a line before or after it, and open
 * reasoning models (on Ollama or OpenRouter) send a <think> block first.
 * Throws when the answer holds no JSON object, so a caller falls back as it
 * did for a malformed answer.
 */
export function parseModelJsonObject(text: string): Record<string, unknown> {
  const answer = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(answer)?.[1];
  const start = answer.indexOf('{');
  const end = answer.lastIndexOf('}');
  const outer = start >= 0 && end > start ? answer.slice(start, end + 1) : undefined;
  for (const candidate of [answer, fenced, outer]) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Not this shape; try the next.
    }
  }
  throw new Error('The model answer holds no JSON object');
}
