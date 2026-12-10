/**
 * Writes that must land in the order they were made: each starts once the one before it settles, so the last choice
 * is the one saved. `after` runs only for the latest write, once it settles, so a refresh never brings back a value
 * a later write has replaced. A failed write does not stop the next one.
 */
export function serialWrites() {
  let tail: Promise<unknown> = Promise.resolve();
  return (write: () => Promise<unknown>, after: () => void) => {
    const mine = tail.then(write).catch(() => undefined);
    tail = mine;
    void mine.then(() => { if (tail === mine) after(); });
  };
}
