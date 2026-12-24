// What GET /api/storage answers (Settings → Storage), and how sizes are shown there.

export type StorageKind = 'drive_files' | 'older_versions' | 'trash' | 'attachments' | 'clips' | 'downloads' | 'other';

type StorageBase = { files_bytes: number; kinds: Record<StorageKind, number> };
export type HostedDisk = { used_bytes: number; limit_bytes: number; remaining_bytes: number; warning: 'near' | 'full' | null };
/** `disk` is null when the disk can't be measured. */
export type StorageUse = StorageBase & (
  | { hosted: true; disk: HostedDisk | null }
  | { hosted: false; disk: { free_bytes: number } | null }
);

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** A size in MB or GB (1024-based, as Drive's sizes are): "0 MB", "1.5 MB", "12.3 GB", "250 GB". */
export function formatStorage(bytes: number): string {
  if (!(bytes > 0)) return '0 MB';
  if (bytes < 0.1 * MB) return 'Under 0.1 MB';
  const inGb = Math.round(bytes / MB) >= 1024;
  const value = bytes / (inGb ? GB : MB);
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${inGb ? 'GB' : 'MB'}`;
}
