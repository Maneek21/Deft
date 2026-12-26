const HANDLES = new Set(['user_group_handle_unique', 'teams_org_handle_unique']);

/** What a write of a team or a mention group gave, or null when somebody else saved its handle at the same moment. */
export async function unlessHandleTaken<T>(write: Promise<T>): Promise<T | null> {
  try {
    return await write;
  } catch (error) {
    const failure = ((error as { cause?: unknown }).cause ?? error) as { code?: string; constraint?: string };
    if (failure.code === '23505' && HANDLES.has(failure.constraint ?? '')) return null;
    throw error;
  }
}
