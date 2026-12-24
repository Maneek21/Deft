/** The most tasks one paste makes. */
export const PASTE_LIMIT = 200;

/** One task for every line that is not empty, in the order of the text. Nothing is cut: the window says when it is too much. */
export const pastedLines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/**
 * The request keys of the lines that are not known to be made. A line that failed may have been made all the same (its
 * answer was lost), so it is asked for again with the key it had, and the server makes it once. Equal lines are tasks of
 * their own: the first one still open has the first key.
 */
export type PastedTaskKeys = Map<string, string[]>;
export const createPastedTaskKeys = (): PastedTaskKeys => new Map();

/** Drops the keys of lines that are no longer in the list, so the same words pasted again later are a new task. */
export function keepPastedTaskKeys(keys: PastedTaskKeys, lines: readonly string[]): void {
  for (const [title, open] of keys) {
    const count = lines.filter((line) => line === title).length;
    if (count === 0) keys.delete(title);
    else open.splice(count);
  }
}

/** The longest wait the server may ask for that is waited out here. */
export const PASTE_WAIT_MAX_MS = 60_000;
/** How often one line is waited for before the sending stops. */
const PASTE_WAITS = 3;

/**
 * `stop`: no other line can be made now either. `blocked`: nor would pressing Create again help. `retryInMs`: the server
 * asked to wait this long (0: it did not say how long). `forget`: the server holds nothing for this key any more (the task
 * was made and then deleted), so the next press asks with a new one. `message`: the server's own words for it.
 */
export type PasteAnswer = { made: true } | { made: false; stop?: boolean; blocked?: boolean; retryInMs?: number; forget?: boolean; message?: string | null };
/** What was made by this press, the lines that were not, what the server said about them, and whether Create can be pressed again now or after how long. */
export type PasteOutcome = { made: number; left: string[]; message: string | null; blocked: boolean; retryInMs?: number };

/** Makes the tasks one after the other, so they are numbered in the order of the list and the server has one at a time. */
export async function sendPastedTasks({ titles, keys, send, onProgress, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: {
  titles: readonly string[];
  keys: PastedTaskKeys;
  send: (title: string, key: string) => Promise<PasteAnswer>;
  onProgress?: (done: number) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<PasteOutcome> {
  const left: string[] = [];
  const failed = new Map<string, number>();
  const messages = new Set<string>();
  const said = () => [...messages].join(' ') || null;
  for (const [index, title] of titles.entries()) {
    const open = keys.get(title) ?? [];
    keys.set(title, open);
    const place = failed.get(title) ?? 0;
    const key = open[place] ??= crypto.randomUUID();
    // No answer at all: the connection is gone, and the lines after it would only wait for the same.
    const ask = () => send(title, key).catch((): PasteAnswer => ({ made: false, stop: true }));
    let answer = await ask();
    for (let waits = 0; !answer.made && answer.retryInMs && answer.retryInMs <= PASTE_WAIT_MAX_MS && waits < PASTE_WAITS; waits += 1) {
      await wait(answer.retryInMs);
      answer = await ask();
    }
    if (answer.made) {
      open.splice(place, 1);
    } else {
      left.push(title);
      if (answer.forget) open[place] = crypto.randomUUID();
      failed.set(title, place + 1);
      if (answer.message) messages.add(/[.!?]$/.test(answer.message) ? answer.message : `${answer.message}.`);
      if (answer.stop || answer.retryInMs !== undefined) {
        return {
          made: index + 1 - left.length, left: [...left, ...titles.slice(index + 1)], message: said(),
          blocked: Boolean(answer.blocked) || answer.retryInMs !== undefined, ...(answer.retryInMs === undefined ? {} : { retryInMs: answer.retryInMs }),
        };
      }
    }
    onProgress?.(index + 1);
  }
  return { made: titles.length - left.length, left, message: said(), blocked: false };
}
