import { formatBytes } from './drive-files';

export type SavedFile = { id: string; name: string; type?: string; size: number };

/** What a saved message says about its files: the name and size of one, or the count of several. "" when none. */
export function savedFilesLabel(files: readonly SavedFile[] | undefined): string {
  if (!files || files.length === 0) return '';
  if (files.length > 1) return `${files.length} files`;
  const [file] = files;
  const size = formatBytes(file!.size);
  return size ? `${file!.name} · ${size}` : file!.name;
}
