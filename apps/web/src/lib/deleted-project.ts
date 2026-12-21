/**
 * The server's own sentence when it refused a change because the project has been deleted, or null for every other
 * refusal. A page may still be open on a project that somebody else has just deleted.
 */
export function projectDeletedText(refusal: unknown): string | null {
  const body = refusal as { code?: unknown; error?: unknown } | null | undefined;
  return body?.code === 'PROJECT_DELETED' && typeof body.error === 'string' ? body.error : null;
}

/** The same from an answer that nobody else reads. */
export async function deletedProjectText(response: Response | null | undefined): Promise<string | null> {
  return response?.status === 409 ? projectDeletedText(await response.json().catch(() => null)) : null;
}
