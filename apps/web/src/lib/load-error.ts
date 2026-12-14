/** A read the server refused. What the page says about it is the page's: the server's words are for developers. */
export class LoadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LoadError';
    this.status = status;
  }
}

/** This person may not read it. Trying again does not help, and what was read before is no longer theirs to see. */
export const isNoAccess = (error: unknown): boolean => error instanceof LoadError && error.status === 403;

const refusals = new Map<string, unknown>();
/**
 * Reads `feed`. Once it was refused it stays refused until a read works again: a server that is down, or a lost connection,
 * in between says nothing about who may read it, and the caller must not show what it read before.
 */
export async function keepingRefusal<T>(feed: string, read: () => Promise<T>): Promise<T> {
  try {
    const value = await read();
    refusals.delete(feed);
    return value;
  } catch (error) {
    if (isNoAccess(error)) refusals.set(feed, error);
    throw refusals.get(feed) ?? error;
  }
}
