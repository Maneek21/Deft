// Makes one picture's chat preview, in its own process (lib/picture-preview.ts
// starts it with an empty environment, one at a time, and stops it when it
// takes too long). Plain JavaScript, so Node runs it without a loader: the
// memory a decoded picture needs, and any crash on a broken one, end with
// this process.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { setPriority } from 'node:os';
import sharp from 'sharp';

/** The preview's long side: a chat picture is drawn at most 400 x 300, twice that on a sharp screen. */
const PREVIEW_SIDE = 800;
// These keep this process below about 200 MB. The EXIF turn never adds to it:
// sharp turns the picture after scaling it.
/** Decoded a few rows at a time (baseline JPEG, plain PNG). */
const MAX_STREAMED_PIXELS = 50_000_000;
/** Many rows are held at once, so a picture with longer rows than this counts as decoded whole. */
const MAX_STREAMED_ROW_BYTES = 65_536;
/** Decoded whole before it can be scaled (progressive JPEG, interlaced PNG, WebP, GIF). */
const MAX_WHOLE_PIXELS = 16_000_000;
const MAX_WHOLE_BYTES = 80_000_000;
const MAX_SIDE = 16_384;
/** Below this, a picture that needs no scaling is shown from its file. */
const SMALL_BYTES = 100 * 1024;
/** A preview is kept in the database: only when it is this small, and this much smaller than the file. */
const MAX_PREVIEW_BYTES = 200 * 1024;
const MAX_PREVIEW_SHARE = 0.6;
/** The second is tried once, when the first is too big. */
const QUALITIES = [80, 55];

// Only the four picture types chat shows; every other decoder stays off.
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpeg', 'VipsForeignLoadPng', 'VipsForeignLoadWebp', 'VipsForeignLoadNsgif'] });
sharp.cache(false);
sharp.concurrency(1);

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest('hex')}`;
}

/** An animated PNG: an acTL chunk comes before the first IDAT. The decoder reads only its first frame. */
async function isAnimatedPng(path) {
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(8);
    let position = 8;
    for (let chunks = 0; chunks < 1000; chunks += 1) {
      const { bytesRead } = await handle.read(head, 0, 8, position);
      if (bytesRead < 8) return false;
      const type = head.toString('latin1', 4, 8);
      if (type === 'acTL') return true;
      if (type === 'IDAT') return false;
      position += 12 + head.readUInt32BE(0);
    }
    return false;
  } finally {
    await handle.close();
  }
}

/** Bytes one decoded row takes. A progressive JPEG is held as two bytes a sample until it is complete. */
function rowBytes({ format, width, channels, depth, isProgressive }) {
  const wide = depth !== 'uchar' || (format === 'jpeg' && isProgressive);
  return width * (channels ?? 4) * (wide ? 2 : 1);
}

async function makePreview({ path, sizeBytes, sha }) {
  if (sha && await sha256(path) !== sha) return { outcome: 'changed' };
  let meta;
  try {
    meta = await sharp(path, { limitInputPixels: MAX_STREAMED_PIXELS }).metadata();
  } catch {
    return { outcome: 'none' };
  }
  const { width, height, autoOrient } = meta;
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) return { outcome: 'none' };
  const size = { width: autoOrient.width, height: autoOrient.height };
  const row = rowBytes(meta);
  const streamed = (meta.format === 'jpeg' || meta.format === 'png') && !meta.isProgressive && row <= MAX_STREAMED_ROW_BYTES;
  if (streamed ? width * height > MAX_STREAMED_PIXELS : width * height > MAX_WHOLE_PIXELS || row * height > MAX_WHOLE_BYTES) {
    return { outcome: 'none', ...size };
  }
  // A moving picture keeps moving: it is shown from its file.
  if ((meta.pages ?? 1) > 1 || (meta.format === 'png' && await isAnimatedPng(path))) return { outcome: 'none', ...size };
  if (Math.max(width, height) <= PREVIEW_SIDE && sizeBytes <= SMALL_BYTES) return { outcome: 'none', ...size };
  try {
    for (const quality of QUALITIES) {
      // Turned as its EXIF says, then written without EXIF, GPS or any other metadata, in sRGB.
      const data = await sharp(path, { limitInputPixels: MAX_STREAMED_PIXELS, sequentialRead: true })
        .autoOrient()
        .resize({ width: PREVIEW_SIDE, height: PREVIEW_SIDE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality, alphaQuality: 90, effort: 4 })
        .toBuffer();
      if (data.length <= Math.min(MAX_PREVIEW_BYTES, sizeBytes * MAX_PREVIEW_SHARE)) return { outcome: 'made', data, ...size };
    }
    // Hardly smaller than the file: the file itself is shown.
    return { outcome: 'none', ...size };
  } catch {
    return { outcome: 'none' };
  }
}

process.once('message', async (request) => {
  try { setPriority(10); } catch { /* The preview is only made at normal priority. */ }
  const answer = await makePreview(request).catch(() => ({ outcome: 'error' }));
  process.send(answer, () => process.disconnect());
});
