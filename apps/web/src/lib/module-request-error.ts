/** A failed App request that keeps the API's error code and HTTP status. */
export class ModuleRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'ModuleRequestError';
    this.status = status;
    this.code = code;
  }
}

/** The error for a failed App request, from the response status and its JSON body. */
export function moduleRequestErrorFrom(status: number, body: unknown, fallback: string): ModuleRequestError {
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  return new ModuleRequestError(
    typeof fields.error === 'string' ? fields.error : fallback,
    status,
    typeof fields.code === 'string' ? fields.code : null,
  );
}

/**
 * True when the viewer is a guest and the App or record was refused or not
 * found. Guests cannot use Apps at all, so the page shows one plain "not
 * available" state for both answers and does not say which it was. Anyone else,
 * and any other failure, keeps the ordinary error with Retry.
 */
export function isModuleGuestRefusal(error: unknown, role: string | null | undefined): boolean {
  if (role !== 'guest' || !(error instanceof ModuleRequestError)) return false;
  return (error.status === 403 && error.code === 'MODULE_ACCESS_DENIED')
    || (error.status === 404 && error.code === 'MODULE_NOT_FOUND');
}
