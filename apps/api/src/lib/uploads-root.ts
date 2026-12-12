import { join } from 'node:path';

/**
 * The folder every uploaded file is written to, on disk: the folder an install
 * has to keep and back up, together with previousUploadsRoot() while earlier
 * clips and emoji are still there. Every writer and reader takes the path from
 * here; none builds its own.
 */
export function uploadsRoot(): string {
  return join(process.cwd(), 'uploads');
}

/**
 * Where voice clips and custom emoji were written before 169: an `uploads`
 * folder two levels up. Some installs mount the same folder at both paths, on
 * others this is a different disk. Nothing is written here any more; files
 * already here are still read and deleted (uploaded-media.ts).
 */
export function previousUploadsRoot(): string {
  return join(process.cwd(), '..', '..', 'uploads');
}
