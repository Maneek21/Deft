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

/**
 * `stop`: no other line can be made now either. `forget`: the server holds nothing for this key any more (the task was made
 * and then deleted), so the next press asks with a new one. `message`: the server's own words for it.
 */
export type PasteAnswer = { made: true } | { made: false; stop?: boolean; forget?: boolean; message?: string | null };
/** What was made by this press, the lines that were not, and why the sending stopped if the server said. */
export type PasteOutcome = { made: number; left: string[]; message: string | null };

/** Makes the tasks one after the other, so they are numbered in the order of the list and the server has one at a time. */
export async function sendPastedTasks({ titles, keys, send, onProgress }: {
  titles: readonly string[];
  keys: PastedTaskKeys;
  send: (title: string, key: string) => Promise<PasteAnswer>;
  onProgress?: (done: number) => void;
}): Promise<PasteOutcome> {
  const left: string[] = [];
  const failed = new Map<string, number>();
  for (const [index, title] of titles.entries()) {
    const open = keys.get(title) ?? [];
    keys.set(title, open);
    const place = failed.get(title) ?? 0;
    const key = open[place] ??= crypto.randomUUID();
    // No answer at all: the connection is gone, and the lines after it would only wait for the same.
    const answer = await send(title, key).catch((): PasteAnswer => ({ made: false, stop: true }));
    if (answer.made) {
      open.splice(place, 1);
    } else {
      left.push(title);
      if (answer.forget) open[place] = crypto.randomUUID();
      failed.set(title, place + 1);
      if (answer.stop) return { made: index + 1 - left.length, left: [...left, ...titles.slice(index + 1)], message: answer.message ?? null };
    }
    onProgress?.(index + 1);
  }
  return { made: titles.length - left.length, left, message: null };
}
