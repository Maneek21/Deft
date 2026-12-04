/** Raster image signatures shared by uploads and legacy-file delivery. */
export function detectEmojiImage(data: Buffer): { extension: string; contentType: string } | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return { extension: 'png', contentType: 'image/png' };
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255)
    return { extension: 'jpg', contentType: 'image/jpeg' };
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6)))
    return { extension: 'gif', contentType: 'image/gif' };
  if (data.length >= 16 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
    && ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('latin1', 12, 16)))
    return { extension: 'webp', contentType: 'image/webp' };
  return null;
}

/** Only a single legacy UUID filename stored by Deft can identify a disk file. */
export function emojiStoredFilename(imageUrl: string): string | null {
  const match = /^\/api\/files\/emoji\/([0-9a-f-]{36}\.[a-zA-Z0-9]+)$/.exec(imageUrl);
  return match?.[1] ?? null;
}
