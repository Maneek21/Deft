// The number on the drive page's Trash tab: deleted documents and deleted files
// together. Undefined leaves it out, so a list that is loading or failed is
// never shown as 0.
export function trashTabCount(
  /** Deleted documents; undefined while loading or when the list failed. */
  documents: number | undefined,
  /** Deleted files. With files switched off, neither pending nor failed. */
  files: { count: number | undefined; pending: boolean; failed: boolean },
): number | undefined {
  if (documents === undefined || files.pending) return undefined;
  const total = documents + (files.failed ? 0 : files.count ?? 0);
  return files.failed && total === 0 ? undefined : total;
}
