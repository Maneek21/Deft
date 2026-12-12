// The audio formats voice messages are recorded in. Most browsers record webm;
// Safari before 18.4 records mp4. The file's extension says which one it is, so
// a transcription provider is never sent one format under the other's name.
import { extname } from 'node:path';

const CONTENT_TYPES = { webm: 'audio/webm', mp4: 'audio/mp4', ogg: 'audio/ogg' } as const;
export type ClipFormat = keyof typeof CONTENT_TYPES;

/** The format of an uploaded recording, from the type the browser gave it; webm when that says nothing known. */
export function clipFormatOfType(mimeType: string): ClipFormat {
  switch (mimeType.split(';')[0]!.trim().toLowerCase()) {
    case 'audio/mp4':
    case 'video/mp4':
    case 'audio/x-m4a':
      return 'mp4';
    case 'audio/ogg':
      return 'ogg';
    default:
      return 'webm';
  }
}

/** The format of a stored recording, from its file name. */
export function clipFormatOfFile(fileName: string): ClipFormat {
  const extension = extname(fileName).slice(1).toLowerCase();
  return Object.hasOwn(CONTENT_TYPES, extension) ? extension as ClipFormat : 'webm';
}

export const clipContentType = (format: ClipFormat): string => CONTENT_TYPES[format];
