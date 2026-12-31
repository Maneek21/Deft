import { PAUSED_READ_MESSAGE } from './paused-notice';

/** A read the server refused. What the page says about it is the page's: the server's words are for developers. */
export class LoadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LoadError';
    this.status = status;
  }
}

/** A read refused because the workspace is paused. Trying again does not help until it opens. */
export class PausedLoadError extends LoadError {
  constructor() {
    super(503, PAUSED_READ_MESSAGE);
    this.name = 'PausedLoadError';
  }
}

/** This person may not read it. Trying again does not help, and what was read before is no longer theirs to see. */
export const isNoAccess = (error: unknown): boolean => error instanceof LoadError && error.status === 403;

/** Refused because the workspace is paused. */
export const isPausedLoadError = (error: unknown): boolean => error instanceof PausedLoadError;

// What was refused, per feed (one thing a session reads as several lists), and what each of its lists last read. `clock`
// gives every read its turn, so that an answer counts from when it was asked for.
type Feed = { refused?: { at: number; error: unknown }; asked: Map<string, number>; worked: Map<string, number> };
const feeds = new Map<string, Feed>();
let clock = 0;
function feedNamed(name: string): Feed {
  const feed = feeds.get(name) ?? { asked: new Map(), worked: new Map() };
  feeds.set(name, feed);
  return feed;
}

/**
 * Reads `list` of `feed`. Once one list was refused, each of them stays refused until it has itself been read again
 * (`listWorked`): a server that is down, a lost connection, another list or an answer asked for before the refusal say
 * nothing about the rows this list still holds. `more`: a later page of a read that has begun.
 */
export async function keepingRefusal<T>(name: string, list: string, read: () => Promise<T>, more = false): Promise<T> {
  const feed = feedNamed(name);
  const at = ++clock;
  if (!more) feed.asked.set(list, at);
  try {
    const value = await read();
    if (feed.refused && feed.refused.at > at) throw feed.refused.error;
    return value;
  } catch (error) {
    if (isNoAccess(error)) {
      if (at > (feed.refused?.at ?? 0)) feed.refused = { at, error };
      throw error;
    }
    throw feed.refused && feed.refused.at > (feed.worked.get(list) ?? 0) ? feed.refused.error : error;
  }
}

/** The whole of `list` was read: what it holds is as new as that read. */
export function listWorked(name: string, list: string) {
  const feed = feedNamed(name);
  feed.worked.set(list, feed.asked.get(list) ?? 0);
}
