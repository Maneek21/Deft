/** How often a transaction runs before its deadlock is reported. A person who writes in several places while they lose their access can end a few in a row. */
export const DEADLOCK_ATTEMPTS = 6;

/** SQLSTATE 40P01 (deadlock_detected), on the error or a cause drizzle wraps it in. */
export function isDeadlock(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '40P01') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Waits before the transaction runs again as a deadlock victim. Any other error, or the last attempt's, is thrown. */
export async function waitAfterDeadlock(error: unknown, attempt: number): Promise<void> {
  if (attempt >= DEADLOCK_ATTEMPTS || !isDeadlock(error)) throw error;
  await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 40)));
}

/** Runs `run`, one whole transaction, again when PostgreSQL ended it to resolve a deadlock. `attempt` starts at 1. */
export async function againAfterDeadlock<T>(run: (attempt: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      await waitAfterDeadlock(error, attempt);
    }
  }
}
