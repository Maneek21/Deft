/**
 * Writes that must land in the order they were made: each starts once the one before it settles, so the last choice
 * is the one saved. `after` runs only for the latest write, once it settles, so a refresh never brings back a value
 * a later write has replaced. A failed write does not stop the next one. Each call returns its own write's result
 * (or failure), for a caller that needs to know.
 */
export function serialWrites() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(write: () => Promise<T>, after: () => void): Promise<T> => {
    const result = tail.then(write);
    void result.catch(() => undefined); // handled here: a caller that ignores the result leaves no unhandled rejection
    const mine = result.then(() => undefined, () => undefined);
    tail = mine;
    void mine.then(() => { if (tail === mine) after(); });
    return result;
  };
}
