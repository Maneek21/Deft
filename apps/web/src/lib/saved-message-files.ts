export type SavedFile = { id: string; name: string; type?: string; size: number };

/** A size the way the message shows it: "26 B", "2 KB", "1.5 MB". */
function fileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`;
}

/** What a saved message says about its files: the name and size of one, or the count of several. "" when none. */
export function savedFilesLabel(files: readonly SavedFile[] | undefined): string {
  if (!files || files.length === 0) return '';
  if (files.length > 1) return `${files.length} files`;
  const [file] = files;
  const size = fileSize(file!.size);
  return size ? `${file!.name} · ${size}` : file!.name;
}
