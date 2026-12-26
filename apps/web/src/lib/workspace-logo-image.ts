import { encodeCanvas, loadImage, unreadable } from './avatar-image';

/** The longest file a person can choose; the API refuses a larger one too. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SIDE = 512;
export const WORKSPACE_LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** PNG, JPEG or WebP by its first bytes, as the API knows them: a browser may leave a file's type empty. */
function isLogoPicture(bytes: Uint8Array): boolean {
  const text = String.fromCharCode(...bytes);
  return text.startsWith('\x89PNG\r\n\x1a\n') || text.startsWith('\xff\xd8\xff') || /^RIFF[^]{4}WEBPVP8[ LX]/.test(text);
}

/**
 * A small square copy of the chosen logo, at most 512 px a side, with the
 * whole logo in it. The rest of the square stays see-through. The error's
 * message is for the person.
 */
export async function workspaceLogoCopy(file: File): Promise<File> {
  if (file.size > MAX_FILE_BYTES) throw new Error('The logo must be 2 MB or smaller.');
  if (!isLogoPicture(new Uint8Array(await file.slice(0, 16).arrayBuffer()))) {
    throw WORKSPACE_LOGO_TYPES.includes(file.type) ? unreadable() : new Error('Use a PNG, JPEG or WebP image.');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await loadImage(url);
    const longest = Math.max(image.naturalWidth, image.naturalHeight);
    if (longest === 0) throw unreadable();
    const side = Math.min(SIDE, longest);
    const width = image.naturalWidth * side / longest;
    const height = image.naturalHeight * side / longest;
    const canvas = document.createElement('canvas');
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext('2d');
    if (!context) throw unreadable();
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, (side - width) / 2, (side - height) / 2, width, height);
    // A browser that cannot write WebP answers with a PNG, which is as good here.
    const copy = await encodeCanvas(canvas, 'image/webp', 0.9);
    if (!copy) throw unreadable();
    return new File([copy], 'logo', { type: copy.type });
  } finally {
    URL.revokeObjectURL(url);
  }
}
