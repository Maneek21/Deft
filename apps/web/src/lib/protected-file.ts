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

export type PictureOriginal = { id: string; width: number; height: number };

/** The full picture behind each preview on screen, by the preview's object address: what the lightbox loads (lightbox.tsx). */
const originals = new Map<string, PictureOriginal>();

export function rememberPictureOriginal(previewUrl: string, original: PictureOriginal): void {
  originals.set(previewUrl, original);
}

export function forgetPictureOriginal(previewUrl: string): void {
  originals.delete(previewUrl);
}

export function pictureOriginal(previewUrl: string): PictureOriginal | null {
  return originals.get(previewUrl) ?? null;
}

/**
 * A picture for a list: its small preview once the server has one, with the
 * full picture's size (`original`); otherwise the file itself and null.
 */
export async function fetchProtectedPicture(
  fileId: string,
  request: ProtectedFileRequest = (path, options) => api.fetch(path, options),
  signal?: AbortSignal,
): Promise<{ blob: Blob; original: PictureOriginal | null }> {
  const response = await request(protectedFilePath(fileId), { signal, headers: { 'X-Deft-Picture': 'preview' } });
  if (!response.ok) throw new Error(await protectedFileError(response));
  const size = /^([1-9]\d{0,5})x([1-9]\d{0,5})$/.exec(response.headers.get('X-Deft-Picture') ?? '');
  return { blob: await response.blob(), original: size ? { id: fileId, width: Number(size[1]), height: Number(size[2]) } : null };
}
