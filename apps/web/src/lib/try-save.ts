/** What to show after a save: nothing when it worked, the server's own words when the text is too long, `fallback` for anything else. */
export async function trySave(save: () => Promise<Response>, fallback: string): Promise<string | null> {
  try {
    const response = await save();
    if (response.ok) return null;
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    return body?.code === 'TEXT_TOO_LONG' && typeof body.error === 'string' ? body.error : fallback;
  } catch {
    return fallback;
  }
}
