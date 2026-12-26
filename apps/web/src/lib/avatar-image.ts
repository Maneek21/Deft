/**
 * A profile photo is saved as a data URL on the account and travels with every
 * member list, and the API refuses a profile request over 64 KB. So a photo
 * that is too large for that is cropped to a small square here, before saving.
 * As a data URL 30 KB is 40,000 characters: the longest summary, tags and
 * keywords a profile can hold, in any script, fit beside it.
 */
const MAX_BYTES = 30_000;
const MAX_FILE_BYTES = 20_000_000;
const SIDE = 256;
const KEEP_AS_IS_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** The photo as a data URL small enough to save. The error's message is for the person. */
export async function avatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file for your avatar.');
  if (file.size > MAX_FILE_BYTES) throw new Error('Avatar image must be under 20MB.');
  if (file.size <= MAX_BYTES && KEEP_AS_IS_TYPES.includes(file.type)) return readDataUrl(file);

  const url = URL.createObjectURL(file);
  try {
    const image = await loadImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = SIDE;
    canvas.height = SIDE;
    const context = canvas.getContext('2d');
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    if (!context || side === 0) throw unreadable();
    context.imageSmoothingQuality = 'high';
    context.drawImage(
      image,
      (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side,
      0, 0, SIDE, SIDE,
    );
    // JPEG, on white, for a browser that cannot write WebP (it answers with a
    // PNG) and for see-through detail, which WebP keeps whole at any quality.
    for (const type of ['image/webp', 'image/jpeg']) {
      if (type === 'image/jpeg') {
        context.globalCompositeOperation = 'destination-over';
        context.fillStyle = 'white';
        context.fillRect(0, 0, SIDE, SIDE);
      }
      for (const quality of [0.85, 0.7, 0.5, 0.3]) {
        const blob = await encodeCanvas(canvas, type, quality);
        if (blob?.type !== type) break;
        if (blob.size <= MAX_BYTES) return await readDataUrl(blob);
      }
    }
    throw unreadable();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function unreadable(): Error {
  return new Error('Could not read that image.');
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(unreadable());
    image.src = url;
  });
}

export function encodeCanvas(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(unreadable());
    reader.readAsDataURL(blob);
  });
}
