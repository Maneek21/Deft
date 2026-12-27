/** What a person ticked (`on`) and unticked in a list of links, by key. The saved links may change underneath. */
export type LinkChoice<T> = ReadonlyMap<string, { link: T; on: boolean }>;

/**
 * The links as they would be saved now: those saved, plus what this person
 * added, minus what they took away. A field with one link holds their own
 * choice, if they made one.
 */
export function chosenLinks<T>(saved: readonly T[], choice: LinkChoice<T>, keyOf: (link: T) => string, multiple: boolean): T[] {
  const added = [...choice.values()].filter((item) => item.on).map((item) => item.link);
  if (!multiple) return choice.size > 0 ? added : [...saved];
  const savedKeys = new Set(saved.map(keyOf));
  return [...saved.filter((link) => choice.get(keyOf(link))?.on !== false), ...added.filter((link) => !savedKeys.has(keyOf(link)))];
}

/** Ticks or unticks one link. Back at what is saved is no choice any more. */
export function toggleLink<T>(saved: readonly T[], choice: LinkChoice<T>, link: T, keyOf: (link: T) => string, multiple: boolean): LinkChoice<T> {
  const key = keyOf(link);
  const on = !chosenLinks(saved, choice, keyOf, multiple).some((item) => keyOf(item) === key);
  const isSaved = saved.some((item) => keyOf(item) === key);
  const next = new Map(multiple ? choice : []);
  next.set(key, { link, on });
  if (multiple ? isSaved === on : on ? isSaved : saved.length === 0) next.delete(key);
  return next;
}
