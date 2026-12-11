/**
 * Task keys in text, and the branch name the task page copies.
 *
 * The GitHub sync closes a task when a merged PR names it as `PREFIX-N` in its
 * title, its body or its branch (apps/api/src/workers/github-sync.ts). The
 * regex captures one or more uppercase letters, a hyphen, and one or more
 * digits, with word boundaries on both sides.
 */
export const TASK_REF_REGEX = /\b([A-Z]+)-(\d+)\b/g;

/** Parse unique (prefix, number) refs out of `text`. Returns an empty list on null/empty. */
export function parseTaskRefs(text: string | null | undefined): Array<{ prefix: string; number: number }> {
  if (!text) return [];
  const seen = new Set<string>();
  const refs: Array<{ prefix: string; number: number }> = [];
  for (const match of text.matchAll(TASK_REF_REGEX)) {
    const prefix = match[1]!;
    const number = Number(match[2]);
    if (!Number.isFinite(number)) continue;
    const key = `${prefix}-${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ prefix, number });
  }
  return refs;
}

/** The longest title part of a branch name, in characters. */
export const TASK_BRANCH_SLUG_MAX = 40;

/**
 * "Copy branch name": `PREFIX-N-short-slug`, e.g. `REF-12-repaint-the-hull`.
 * The key keeps the project's prefix in upper case so the sync reads it back;
 * the slug is lower case, so nothing in the title can read as another task.
 * Accents become their plain letters; anything else outside a-z and 0-9 is a
 * word break. The slug is cut at a word boundary (or, for one very long word,
 * at the limit). A title with nothing to keep gives the key alone. A prefix
 * keeps only its letters and digits; with none left, the branch is `task-N`.
 */
export function taskBranchName(prefix: string, number: number, title: string): string {
  const key = prefix.toUpperCase().replace(/[^A-Z0-9]+/g, '');
  const head = key ? `${key}-${number}` : `task-${number}`;
  const words = title
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  let slug = '';
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > TASK_BRANCH_SLUG_MAX) {
      if (!slug) slug = word.slice(0, TASK_BRANCH_SLUG_MAX);
      break;
    }
    slug = next;
  }
  return slug ? `${head}-${slug}` : head;
}
