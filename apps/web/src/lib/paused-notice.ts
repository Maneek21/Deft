/**
 * A paused workspace (the API started with DEFT_PAUSED_START=true) can be read
 * but not changed. GET /api/auth/me reports `paused: { reason }` to signed-in
 * people; every refused request answers 503 `{ code: 'PAUSED' }`.
 */
export type PausedReason = 'restore_review' | 'billing' | 'emergency_stop' | 'read_only';
export type PausedNotice = { reason: PausedReason };

export const PAUSED_BANNER_TEXT: Record<PausedReason, string> = {
  billing:
    'This workspace is paused because a payment is overdue. You can read messages, tasks and documents, but nothing can be changed, ' +
    'and AI, notifications and live updates are off. The workspace owner can restore it by paying the outstanding invoice.',
  restore_review:
    'This workspace is being checked after a restore. You can read messages, tasks and documents, but nothing can be changed yet.',
  emergency_stop:
    'Outgoing activity in this workspace is stopped while a problem is looked into. You can still sign in and read ' +
    'messages and tasks, but nothing can be changed, and link previews, notifications and AI are off. Scheduled ' +
    'messages and reminders wait until the stop is lifted.',
  read_only:
    'This workspace is paused. You can read messages, tasks and documents, but nothing can be changed, ' +
    'and AI, notifications and live updates are off. An owner or admin of the workspace can tell you more.',
};

export const REOPENED_BANNER_TEXT = 'This workspace is open again. Send or copy what you have typed, then reload the page.';

/** Shown in place of the server's operator wording when a change is refused. */
export const PAUSED_WRITE_MESSAGE = 'Nothing was changed: this workspace is paused. See the notice at the top of the page.';
/** The same as PAUSED_READ_MESSAGE, for the bell's panel, which can cover the notice. */
export const PAUSED_PANEL_MESSAGE = 'This is not available while the workspace is paused.';
/** Shown when a read is refused (a few reads would change shared state). */
export const PAUSED_READ_MESSAGE = `${PAUSED_PANEL_MESSAGE} See the notice at the top of the page.`;

/** On the password pages, where nobody is signed in: no reason. */
export const PAUSED_PASSWORD_MESSAGE =
  'This workspace is paused. It is read-only for now, so passwords cannot be changed. Try again later or ask an owner.';

/** On the invitation page, where nobody is signed in: no reason. */
export const PAUSED_INVITE_MESSAGE =
  'Nobody can join while Deft is read-only. Try this invitation again when Deft is open.';

/** Fired on window whenever the API or realtime refuses something as paused. */
export const PAUSED_REFUSED_EVENT = 'deft:paused-refused';

/**
 * Absent or not an object: not paused. An object is the API saying it is
 * paused; a reason this build does not know still gets the neutral notice,
 * because hiding the banner while changes are refused is the worse failure.
 */
export function parsePausedNotice(value: unknown): PausedNotice | null {
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { reason?: unknown }).reason;
  if (reason === 'billing' || reason === 'restore_review' || reason === 'emergency_stop' || reason === 'read_only') return { reason };
  // A paused install with an unknown reason still gets the neutral notice.
  return { reason: 'restore_review' };
}

export function reportPausedRefusal(): void {
  if (typeof window === 'undefined') return;
  const EventCtor = (window as { Event?: typeof Event }).Event ?? Event;
  window.dispatchEvent(new EventCtor(PAUSED_REFUSED_EVENT));
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether the API refused this because the workspace is paused. The response can still be read. */
export async function isPausedRefusal(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const body: unknown = await response.clone().json().catch(() => null);
  return Boolean(body) && typeof body === 'object' && (body as { code?: unknown }).code === 'PAUSED';
}

/** The calmed paused-workspace message from a parsed refusal body, or null for any other answer. */
export function pausedRefusalMessage(body: unknown, status?: number): string | null {
  if (status !== undefined && status !== 503) return null;
  if (!body || typeof body !== 'object' || (body as { code?: unknown }).code !== 'PAUSED') return null;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && error.trim() ? error : PAUSED_WRITE_MESSAGE;
}

/** The calmed paused-workspace message from a Response, or null for any other answer. The response can still be read. */
export async function pausedResponseMessage(response: Response | null | undefined): Promise<string | null> {
  if (!response || response.status !== 503) return null;
  return pausedRefusalMessage(await response.clone().json().catch(() => null), response.status);
}

/**
 * Calms a 503 PAUSED reply from XMLHttpRequest (uploads), reporting it and
 * swapping in the calm message in place of the server's raw body.
 */
export function calmPausedBody(status: number, body: unknown, method = 'POST'): unknown {
  if (!pausedRefusalMessage(body, status)) return body;
  const write = !READ_METHODS.has(method.toUpperCase());
  reportPausedRefusal();
  return { error: write ? PAUSED_WRITE_MESSAGE : PAUSED_READ_MESSAGE, code: 'PAUSED' };
}

/**
 * When the API refused a request because the workspace is paused, report it
 * (the session is rechecked if needed) and hand callers a calm message in place of the
 * server's operator wording. Any other response passes through untouched.
 */
export async function calmPausedRefusal(response: Response, method: string): Promise<Response> {
  if (!(await isPausedRefusal(response))) return response;
  const write = !READ_METHODS.has(method.toUpperCase());
  reportPausedRefusal();
  return new Response(JSON.stringify({ error: write ? PAUSED_WRITE_MESSAGE : PAUSED_READ_MESSAGE, code: 'PAUSED' }), {
    status: 503,
    statusText: response.statusText,
    headers: { 'Content-Type': 'application/json' },
  });
}
