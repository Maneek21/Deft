/**
 * Reads of one list, kept in order. Only the newest read's answer is used, so a slow older one never replaces it, and a
 * read that failed is tried again, at the approvals queue's own pace, until one works.
 *
 * `behind` says whether what was last used may be out of date: from the start of a read until one succeeds.
 */
export function inOrder<Answer extends { ok: boolean }>(
  read: () => Promise<Answer>,
  apply: (answer: Answer & { ok: true }) => void,
  behind: (value: boolean) => void,
  again = 15_000,
) {
  let newest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (): Promise<void> => {
    const mine = ++newest;
    clearTimeout(timer);
    behind(true);
    const answer = await read();
    if (mine !== newest) return;
    if (!answer.ok) {
      timer = setTimeout(() => { void run(); }, again);
      return;
    }
    apply(answer as Answer & { ok: true });
    behind(false);
  };
  /** Nothing asked for before this is used or tried again. */
  const stop = () => { newest++; clearTimeout(timer); };
  return { run, stop };
}
