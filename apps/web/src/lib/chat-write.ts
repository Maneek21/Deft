import { pausedRefusalMessage } from './paused-notice';

/**
 * Whether a chat write (an edit, a delete, a reaction, a pin) was done, and
 * what the server said if it was not. A request that never reached the server
 * is a failure like any other. `settled` lists answers that mean the thing is
 * already as the person asked, such as 409 for a pin that is already there.
 */
export async function tryChatWrite(
  write: () => Promise<Response>,
  settled: readonly number[] = [],
): Promise<{ done: boolean; said: string | null; paused?: boolean; archived?: boolean }> {
  try {
    const response = await write();
    if (response.ok) return { done: true, said: null };
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    // An archived space takes nothing new; that is not the same as being there already.
    if (settled.includes(response.status) && body?.code !== 'SPACE_ARCHIVED') return { done: true, said: null };
    const paused = pausedRefusalMessage(body, response.status);
    if (paused) return { done: false, said: paused, paused: true };
    const archived = body?.code === 'SPACE_ARCHIVED';
    return {
      done: false,
      said: typeof body?.error === 'string' && body.error.trim() ? body.error : null,
      ...(archived ? { archived: true } : {}),
    };
  } catch {
    return { done: false, said: null };
  }
}
