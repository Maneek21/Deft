import { api } from './api';

export type ProtectedFileRequest = (
  path: string,
  options?: RequestInit,
) => Promise<Response>;

export function protectedFilePath(fileId: string): string {
  const normalizedId = fileId.trim();
  if (!normalizedId) throw new Error('Attachment id is required');
  return `/api/files/${encodeURIComponent(normalizedId)}`;
}

async function protectedFileError(response: Response): Promise<string> {
  const body = await response.clone().json().catch(() => null) as {
    error?: unknown;
    message?: unknown;
  } | null;
  if (typeof body?.error === 'string' && body.error.trim()) return body.error;
  if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  return `Unable to open attachment (${response.status})`;
}

export async function fetchProtectedFile(
  fileId: string,
  request: ProtectedFileRequest = (path, options) => api.fetch(path, options),
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await request(protectedFilePath(fileId), { signal });
  if (!response.ok) throw new Error(await protectedFileError(response));
  return response.blob();
}

/** The full picture behind a preview, and its size when the server's answer told it. */
export type PictureOriginal = { id: string; width?: number; height?: number };

/** A picture on screen: its file, and the full picture to load when what is shown is only its preview. */
export type ShownPicture = { file: { id: string; name: string }; original: PictureOriginal | null };

/** Every picture on screen, by its object address: what the lightbox loads and downloads (lightbox.tsx). */
const shown = new Map<string, ShownPicture>();

export function rememberShownPicture(objectUrl: string, picture: ShownPicture): void {
  shown.set(objectUrl, picture);
}

export function forgetShownPicture(objectUrl: string): void {
  shown.delete(objectUrl);
}

export function shownPicture(objectUrl: string): ShownPicture | null {
  return shown.get(objectUrl) ?? null;
}

/** Whether an answer without a readable picture size may still be a preview: always WebP, under its own name (apps/api routes/upload.ts). */
function mayBePreview(blob: Blob, disposition: string | null): boolean {
  return blob.type === 'image/webp' && (disposition === null || disposition.endsWith('filename="preview.webp"'));
}

/**
 * A picture for a list: its small preview once the server has one, with the
 * full picture (`original`); otherwise the file itself and null.
 */
export async function fetchProtectedPicture(
  fileId: string,
  request: ProtectedFileRequest = (path, options) => api.fetch(path, options),
  signal?: AbortSignal,
): Promise<{ blob: Blob; original: PictureOriginal | null }> {
  const response = await request(protectedFilePath(fileId), { signal, headers: { 'X-Deft-Picture': 'preview' } });
  if (!response.ok) throw new Error(await protectedFileError(response));
  const size = /^([1-9]\d{0,5})x([1-9]\d{0,5})$/.exec(response.headers.get('X-Deft-Picture') ?? '');
  const blob = await response.blob();
  if (size) return { blob, original: { id: fileId, width: Number(size[1]), height: Number(size[2]) } };
  return { blob, original: mayBePreview(blob, response.headers.get('Content-Disposition')) ? { id: fileId } : null };
}
