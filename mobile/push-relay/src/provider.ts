/** One encrypted message on its way to a phone. The relay never looks inside `body`. */
export type Outgoing = { token: string; sandbox: boolean; body: Buffer; ttlSeconds: number };

/**
 * What the provider said. `reason` is for the log: a fixed word or a provider's error name, never anything that
 * came from the caller.
 */
export type Outcome =
  | { kind: 'accepted' }
  | { kind: 'gone'; reason: string }
  | { kind: 'too-large'; reason: string }
  | { kind: 'busy'; reason: string; retryAfterSeconds: number }
  /** The provider is down or unreachable: worth trying again. */
  | { kind: 'unavailable'; reason: string }
  /** The provider refused the relay itself, for example its key. */
  | { kind: 'refused'; reason: string };

export interface Provider {
  send(message: Outgoing): Promise<Outcome>;
  close(): void;
}

/** A provider's error name as it may appear in the log: letters and underscores only. */
export function safeReason(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[A-Za-z_]{1,60}$/.test(value) ? value : fallback;
}

/** Retry-After in seconds from 1 to an hour; a minute when absent or not a number. */
export function retryAfterSeconds(value: unknown): number {
  const seconds = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : 60;
  return Math.min(3600, Math.max(1, seconds));
}

/** Node's error code for the log, never the message, which can hold an address or a path. */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code
    ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? code : 'NETWORK_ERROR';
}
