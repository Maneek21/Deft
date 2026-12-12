/**
 * Whether a chat write (an edit, a delete, a reaction, a pin) was done, and
 * what the server said if it was not. A request that never reached the server
 * is a failure like any other. `settled` lists answers that mean the thing is
 * already as the person asked, such as 409 for a pin that is already there.
 */
export async function tryChatWrite(
  write: () => Promise<Response>,
  settled: readonly number[] = [],
): Promise<{ done: boolean; said: string | null }> {
  try {
    const response = await write();
    if (response.ok || settled.includes(response.status)) return { done: true, said: null };
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    return { done: false, said: typeof body?.error === 'string' && body.error.trim() ? body.error : null };
  } catch {
    return { done: false, said: null };
  }
}
