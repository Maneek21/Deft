import { exporting, takeTurn } from '../../src/lib/task-csv-export.js';

/** Asks for a CSV export while every place to make one is taken, does `meanwhile` once it waits, and lets it go on. */
export async function whileItWaits<T>(userId: string, ask: () => Promise<T> | T, meanwhile: () => Promise<unknown>): Promise<T> {
  const places = [await takeTurn(), await takeTurn()];
  try {
    const answer = Promise.resolve(ask());
    answer.catch(() => undefined);
    for (let i = 0; !exporting.has(userId); i += 1) {
      if (i === 200) throw new Error('The export was never asked for');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await meanwhile();
    for (const giveBack of places.splice(0)) giveBack();
    return await answer;
  } finally {
    for (const giveBack of places) giveBack();
  }
}
