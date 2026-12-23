/**
 * The answer to a request a settings page made. A request that failed or was
 * refused is never an empty list, and never something that was done.
 */
export type Answer<T> =
  | { ok: true; data: T }
  | Refusal;
/** `code` is the server's name for what went wrong, when it gave one. */
type Refusal = { ok: false; refused: boolean; reason: string; code?: string };

/** For something to show: good only with an answer that can be read. Never throws. */
export async function read<T>(request: Promise<Response>): Promise<Answer<T>> {
  try {
    const res = await request;
    const body: unknown = await res.json().catch(() => undefined);
    if (res.ok && body !== undefined) return { ok: true, data: body as T };
    return no(res.status, body);
  } catch {
    return unreachable();
  }
}

/** For something to do (a delete, a switch): good by the status alone. Never throws. */
export async function send(request: Promise<Response>): Promise<Answer<undefined>> {
  try {
    const res = await request;
    if (res.ok) return { ok: true, data: undefined };
    return no(res.status, await res.json().catch(() => undefined));
  } catch {
    return unreachable();
  }
}

/** The `ref` of a message that can open out of sight of the button that was pressed. */
export function bringIntoView(message: HTMLElement | null): void {
  message?.scrollIntoView({ block: 'nearest' });
}

function no(status: number, body: unknown): Refusal {
  const refused = status === 403;
  const said = (body as { error?: unknown } | undefined)?.error;
  const reason = typeof said === 'string' && said
    ? said
    : refused ? 'You don’t have access to do this.' : 'The server could not do it. Try again.';
  const code = (body as { code?: unknown } | undefined)?.code;
  return { ok: false, refused, reason, ...(typeof code === 'string' ? { code } : {}) };
}

function unreachable(): Refusal {
  return { ok: false, refused: false, reason: 'Check your connection and try again.' };
}
