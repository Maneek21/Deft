export const MAX_EMOJI_DIMENSION = 1024;
export const MAX_EMOJI_FRAMES = 128;
export const MAX_EMOJI_DECODED_PIXELS = 4_194_304;

const MAX_PNG_CHUNKS = 4096;
const MAX_JPEG_SEGMENTS = 512;
const MAX_GIF_BLOCKS = 4096;
const MAX_GIF_SUB_BLOCKS = 131_072;
const MAX_WEBP_CHUNKS = 4096;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type RasterImageSignature = {
  extension: 'png' | 'jpg' | 'gif' | 'webp';
  contentType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
};

export type EmojiImageFailureReason = 'format' | 'dimensions' | 'frames';

export type EmojiImageInspection =
  | (RasterImageSignature & {
      ok: true;
      width: number;
      height: number;
      frames: number;
    })
  | {
      ok: false;
      reason: EmojiImageFailureReason;
    };

export type DetectedEmojiImage = RasterImageSignature & {
  width: number;
  height: number;
  frames: number;
};

function readU24LE(data: Buffer, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16);
}

function validateSideDimensions(width: number, height: number): EmojiImageFailureReason | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    return 'format';
  }
  if (width > MAX_EMOJI_DIMENSION || height > MAX_EMOJI_DIMENSION) {
    return 'dimensions';
  }
  return null;
}

function exceedsFrameBudget(width: number, height: number, frames: number): boolean {
  return frames > MAX_EMOJI_FRAMES || width * height * frames > MAX_EMOJI_DECODED_PIXELS;
}

function inspectPngImage(data: Buffer): EmojiImageInspection {
  // 8-byte PNG signature + 4-byte length + 4-byte "IHDR" + 13-byte payload + 4-byte CRC = 33 bytes
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: 'format' };
  }
  const ihdrLen = data.readUInt32BE(8);
  if (ihdrLen !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') {
    return { ok: false, reason: 'format' };
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const dimError = validateSideDimensions(width, height);
  if (dimError) {
    return { ok: false, reason: dimError };
  }

  let offset = 33;
  let acTLFrames = 0;
  let sawAcTL = false;
  let fcTLCount = 0;
  let maxFrameW = width;
  let maxFrameH = height;
  let sawIend = false;

  for (let chunks = 0; chunks < MAX_PNG_CHUNKS && offset < data.length; chunks += 1) {
    if (offset + 12 > data.length) {
      return { ok: false, reason: 'format' };
    }
    const chunkLen = data.readUInt32BE(offset);
    if (chunkLen > 0x7fffffff || chunkLen > data.length - offset - 12) {
      return { ok: false, reason: 'format' };
    }
    const chunkType = data.toString('latin1', offset + 4, offset + 8);
    const payloadOffset = offset + 8;

    if (chunkType === 'acTL') {
      if (chunkLen !== 8 || sawAcTL) {
        return { ok: false, reason: 'format' };
      }
      sawAcTL = true;
      const numFrames = data.readUInt32BE(payloadOffset);
      if (numFrames < 1) {
        return { ok: false, reason: 'format' };
      }
      acTLFrames = numFrames;
      if (exceedsFrameBudget(maxFrameW, maxFrameH, Math.max(acTLFrames, fcTLCount))) {
        return { ok: false, reason: 'frames' };
      }
    } else if (chunkType === 'fcTL') {
      if (chunkLen !== 26) {
        return { ok: false, reason: 'format' };
      }
      const frameW = data.readUInt32BE(payloadOffset + 4);
      const frameH = data.readUInt32BE(payloadOffset + 8);
      const xOffset = data.readUInt32BE(payloadOffset + 12);
      const yOffset = data.readUInt32BE(payloadOffset + 16);
      const frameDimError = validateSideDimensions(frameW, frameH);
      if (frameDimError) {
        return { ok: false, reason: frameDimError };
      }
      const rightEdge = xOffset + frameW;
      const bottomEdge = yOffset + frameH;
      if (
        rightEdge > width
        || bottomEdge > height
        || rightEdge > MAX_EMOJI_DIMENSION
        || bottomEdge > MAX_EMOJI_DIMENSION
      ) {
        return { ok: false, reason: 'dimensions' };
      }
      fcTLCount += 1;
      if (rightEdge > maxFrameW) maxFrameW = rightEdge;
      if (bottomEdge > maxFrameH) maxFrameH = bottomEdge;
      if (exceedsFrameBudget(maxFrameW, maxFrameH, Math.max(acTLFrames, fcTLCount))) {
        return { ok: false, reason: 'frames' };
      }
    } else if (chunkType === 'IEND') {
      if (chunkLen !== 0) {
        return { ok: false, reason: 'format' };
      }
      sawIend = true;
      break;
    }

    offset += 12 + chunkLen;
  }

  if (offset < data.length && !sawIend) {
    return { ok: false, reason: 'format' };
  }

  const frames = Math.max(1, acTLFrames, fcTLCount);
  if (exceedsFrameBudget(maxFrameW, maxFrameH, frames)) {
    return { ok: false, reason: 'frames' };
  }
  return { ok: true, extension: 'png', contentType: 'image/png', width, height, frames };
}

function inspectJpegImage(data: Buffer): EmojiImageInspection {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
    return { ok: false, reason: 'format' };
  }
  let offset = 2;
  for (let steps = 0; steps < MAX_JPEG_SEGMENTS && offset < data.length; steps += 1) {
    let fill = 0;
    while (offset < data.length && data[offset] === 0xff && fill < 64) {
      offset += 1;
      fill += 1;
    }
    if (fill === 0 || offset >= data.length || data[offset] === 0xff) {
      return { ok: false, reason: 'format' };
    }
    const marker = data[offset]!;
    offset += 1;

    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) {
      return { ok: false, reason: 'format' };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > data.length) {
      return { ok: false, reason: 'format' };
    }
    const segmentLength = data.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > data.length) {
      return { ok: false, reason: 'format' };
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7 || offset + 7 > data.length) {
        return { ok: false, reason: 'format' };
      }
      const height = data.readUInt16BE(offset + 3);
      const width = data.readUInt16BE(offset + 5);
      const dimError = validateSideDimensions(width, height);
      if (dimError) {
        return { ok: false, reason: dimError };
      }
      return { ok: true, extension: 'jpg', contentType: 'image/jpeg', width, height, frames: 1 };
    }

    offset += segmentLength;
  }
  return { ok: false, reason: 'format' };
}

function skipGifSubBlocks(data: Buffer, startOffset: number): number | null {
  let offset = startOffset;
  for (let i = 0; i < MAX_GIF_SUB_BLOCKS; i += 1) {
    if (offset >= data.length) {
      return null;
    }
    const subBlockSize = data[offset]!;
    offset += 1;
    if (subBlockSize === 0) {
      return offset;
    }
    if (offset + subBlockSize > data.length) {
      return null;
    }
    offset += subBlockSize;
  }
  return null;
}

function skipGifExtension(data: Buffer, startOffset: number): number | null {
  let offset = startOffset;
  if (offset >= data.length) {
    return null;
  }
  const label = data[offset]!;
  offset += 1;

  if (label === 0xf9) {
    // Graphic Control Extension: 4-byte block followed immediately by 0x00 terminator.
    if (offset + 6 > data.length || data[offset] !== 4 || data[offset + 5] !== 0) {
      return null;
    }
    return offset + 6;
  }

  if (label === 0xff) {
    // Application Extension: 11-byte identifier sub-block followed by data sub-blocks.
    if (offset + 12 > data.length || data[offset] !== 11) {
      return null;
    }
    const idStart = offset + 1;
    const appId = data.toString('latin1', idStart, idStart + 11);
    offset = idStart + 11;

    if (appId === 'NETSCAPE2.0' || appId === 'ANIMEXTS1.0') {
      let subBlocks = 0;
      for (let i = 0; i < MAX_GIF_SUB_BLOCKS; i += 1) {
        if (offset >= data.length) {
          return null;
        }
        const subBlockSize = data[offset]!;
        offset += 1;
        if (subBlockSize === 0) {
          return subBlocks > 0 ? offset : null;
        }
        if (subBlockSize < 3 || offset + subBlockSize > data.length) {
          return null;
        }
        offset += subBlockSize;
        subBlocks += 1;
      }
      return null;
    }

    return skipGifSubBlocks(data, offset);
  }

  if (label === 0x01) {
    // Plain Text Extension: 12-byte header sub-block followed by data sub-blocks.
    if (offset + 13 > data.length || data[offset] !== 12) {
      return null;
    }
    return skipGifSubBlocks(data, offset + 13);
  }

  return skipGifSubBlocks(data, offset);
}

function inspectGifImage(data: Buffer): EmojiImageInspection {
  if (data.length < 13) {
    return { ok: false, reason: 'format' };
  }
  const header = data.toString('latin1', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') {
    return { ok: false, reason: 'format' };
  }
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  const dimError = validateSideDimensions(width, height);
  if (dimError) {
    return { ok: false, reason: dimError };
  }

  let offset = 13;
  const packed = data[10]!;
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
    if (offset > data.length) {
      return { ok: false, reason: 'format' };
    }
  }

  let frames = 0;
  let maxFrameW = width;
  let maxFrameH = height;
  let sawTrailer = false;

  for (let blocks = 0; blocks < MAX_GIF_BLOCKS && offset < data.length; blocks += 1) {
    const introducer = data[offset]!;
    offset += 1;

    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      const nextOffset = skipGifExtension(data, offset);
      if (nextOffset === null) {
        return { ok: false, reason: 'format' };
      }
      offset = nextOffset;
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > data.length) {
        return { ok: false, reason: 'format' };
      }
      const frameLeft = data.readUInt16LE(offset);
      const frameTop = data.readUInt16LE(offset + 2);
      const frameW = data.readUInt16LE(offset + 4);
      const frameH = data.readUInt16LE(offset + 6);
      const imgPacked = data[offset + 8]!;
      offset += 9;

      const frameDimError = validateSideDimensions(frameW, frameH);
      if (frameDimError) {
        return { ok: false, reason: frameDimError };
      }
      const rightEdge = frameLeft + frameW;
      const bottomEdge = frameTop + frameH;
      if (rightEdge > MAX_EMOJI_DIMENSION || bottomEdge > MAX_EMOJI_DIMENSION) {
        return { ok: false, reason: 'dimensions' };
      }
      frames += 1;
      if (rightEdge > maxFrameW) maxFrameW = rightEdge;
      if (bottomEdge > maxFrameH) maxFrameH = bottomEdge;
      if (maxFrameW > MAX_EMOJI_DIMENSION || maxFrameH > MAX_EMOJI_DIMENSION) {
        return { ok: false, reason: 'dimensions' };
      }
      if (exceedsFrameBudget(maxFrameW, maxFrameH, frames)) {
        return { ok: false, reason: 'frames' };
      }

      if ((imgPacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset > data.length) {
          return { ok: false, reason: 'format' };
        }
      }
      if (offset >= data.length) {
        return { ok: false, reason: 'format' };
      }
      offset += 1; // LZW minimum code size
      const nextOffset = skipGifSubBlocks(data, offset);
      if (nextOffset === null) {
        return { ok: false, reason: 'format' };
      }
      offset = nextOffset;
      continue;
    }

    return { ok: false, reason: 'format' };
  }

  if (frames < 1 || (!sawTrailer && offset < data.length)) {
    return { ok: false, reason: 'format' };
  }
  return { ok: true, extension: 'gif', contentType: 'image/gif', width: maxFrameW, height: maxFrameH, frames };
}

type WebpBitstreamInspection =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: EmojiImageFailureReason };

function inspectWebpVp8Payload(
  data: Buffer,
  payloadOffset: number,
  payloadSize: number,
): WebpBitstreamInspection {
  if (
    payloadSize <= 10
    || payloadOffset + payloadSize > data.length
    || (data[payloadOffset]! & 0x01) !== 0
    || data[payloadOffset + 3] !== 0x9d
    || data[payloadOffset + 4] !== 0x01
    || data[payloadOffset + 5] !== 0x2a
  ) {
    return { ok: false, reason: 'format' };
  }
  const width = data.readUInt16LE(payloadOffset + 6) & 0x3fff;
  const height = data.readUInt16LE(payloadOffset + 8) & 0x3fff;
  const dimError = validateSideDimensions(width, height);
  if (dimError) {
    return { ok: false, reason: dimError };
  }
  return { ok: true, width, height };
}

function inspectWebpVp8lPayload(
  data: Buffer,
  payloadOffset: number,
  payloadSize: number,
): WebpBitstreamInspection {
  if (
    payloadSize <= 5
    || payloadOffset + payloadSize > data.length
    || data[payloadOffset] !== 0x2f
  ) {
    return { ok: false, reason: 'format' };
  }
  const b0 = data[payloadOffset + 1]!;
  const b1 = data[payloadOffset + 2]!;
  const b2 = data[payloadOffset + 3]!;
  const b3 = data[payloadOffset + 4]!;
  const width = 1 + (b0 | ((b1 & 0x3f) << 8));
  const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
  const dimError = validateSideDimensions(width, height);
  if (dimError) {
    return { ok: false, reason: dimError };
  }
  return { ok: true, width, height };
}

function inspectWebpImage(data: Buffer): EmojiImageInspection {
  if (
    data.length < 20
    || data.toString('latin1', 0, 4) !== 'RIFF'
    || data.toString('latin1', 8, 12) !== 'WEBP'
  ) {
    return { ok: false, reason: 'format' };
  }
  const riffSize = data.readUInt32LE(4);
  if (riffSize < 12 || 8 + riffSize > data.length) {
    return { ok: false, reason: 'format' };
  }
  const riffEnd = 8 + riffSize;
  const chunkTag = data.toString('latin1', 12, 16);
  const chunkSize = data.readUInt32LE(16);
  if (20 + chunkSize > riffEnd) {
    return { ok: false, reason: 'format' };
  }

  if (chunkTag === 'VP8 ') {
    const parsed = inspectWebpVp8Payload(data, 20, chunkSize);
    if (!parsed.ok) {
      return parsed;
    }
    return { ok: true, extension: 'webp', contentType: 'image/webp', width: parsed.width, height: parsed.height, frames: 1 };
  }

  if (chunkTag === 'VP8L') {
    const parsed = inspectWebpVp8lPayload(data, 20, chunkSize);
    if (!parsed.ok) {
      return parsed;
    }
    return { ok: true, extension: 'webp', contentType: 'image/webp', width: parsed.width, height: parsed.height, frames: 1 };
  }

  if (chunkTag === 'VP8X') {
    if (chunkSize < 10 || riffEnd < 30) {
      return { ok: false, reason: 'format' };
    }
    const isAnimated = (data[20]! & 0x02) !== 0;
    const canvasW = 1 + readU24LE(data, 24);
    const canvasH = 1 + readU24LE(data, 27);
    const dimError = validateSideDimensions(canvasW, canvasH);
    if (dimError) {
      return { ok: false, reason: dimError };
    }

    let offset = 20 + chunkSize + (chunkSize & 1);
    let anmfCount = 0;
    let staticBitstreamCount = 0;
    let maxFrameW = canvasW;
    let maxFrameH = canvasH;

    for (let chunks = 0; chunks < MAX_WEBP_CHUNKS && offset < riffEnd; chunks += 1) {
      if (offset + 8 > riffEnd) {
        return { ok: false, reason: 'format' };
      }
      const subTag = data.toString('latin1', offset, offset + 4);
      const subSize = data.readUInt32LE(offset + 4);
      const subPayload = offset + 8;
      if (subPayload + subSize > riffEnd) {
        return { ok: false, reason: 'format' };
      }

      if (subTag === 'ANMF') {
        if (!isAnimated || subSize < 16) {
          return { ok: false, reason: 'format' };
        }
        const frameX = readU24LE(data, subPayload) * 2;
        const frameY = readU24LE(data, subPayload + 3) * 2;
        const frameW = 1 + readU24LE(data, subPayload + 6);
        const frameH = 1 + readU24LE(data, subPayload + 9);
        const frameDimError = validateSideDimensions(frameW, frameH);
        if (frameDimError) {
          return { ok: false, reason: frameDimError };
        }
        const rightEdge = frameX + frameW;
        const bottomEdge = frameY + frameH;
        if (
          rightEdge > canvasW
          || bottomEdge > canvasH
          || rightEdge > MAX_EMOJI_DIMENSION
          || bottomEdge > MAX_EMOJI_DIMENSION
        ) {
          return { ok: false, reason: 'dimensions' };
        }

        const frameEnd = subPayload + subSize;
        let frameOffset = subPayload + 16;
        let sawFrameBitstream = false;
        for (let inner = 0; inner < MAX_WEBP_CHUNKS && frameOffset < frameEnd; inner += 1) {
          if (frameOffset + 8 > frameEnd) {
            return { ok: false, reason: 'format' };
          }
          const innerTag = data.toString('latin1', frameOffset, frameOffset + 4);
          const innerSize = data.readUInt32LE(frameOffset + 4);
          const innerPayload = frameOffset + 8;
          if (innerPayload + innerSize > frameEnd) {
            return { ok: false, reason: 'format' };
          }
          if (innerTag === 'VP8 ' || innerTag === 'VP8L') {
            if (sawFrameBitstream) {
              return { ok: false, reason: 'format' };
            }
            const parsed = innerTag === 'VP8 '
              ? inspectWebpVp8Payload(data, innerPayload, innerSize)
              : inspectWebpVp8lPayload(data, innerPayload, innerSize);
            if (!parsed.ok) {
              return parsed;
            }
            if (
              parsed.width > frameW
              || parsed.height > frameH
              || parsed.width > MAX_EMOJI_DIMENSION
              || parsed.height > MAX_EMOJI_DIMENSION
            ) {
              return { ok: false, reason: 'dimensions' };
            }
            sawFrameBitstream = true;
          }
          frameOffset = innerPayload + innerSize + (innerSize & 1);
        }
        if (frameOffset < frameEnd || !sawFrameBitstream) {
          return { ok: false, reason: 'format' };
        }

        anmfCount += 1;
        if (rightEdge > maxFrameW) maxFrameW = rightEdge;
        if (bottomEdge > maxFrameH) maxFrameH = bottomEdge;
        if (exceedsFrameBudget(maxFrameW, maxFrameH, anmfCount)) {
          return { ok: false, reason: 'frames' };
        }
      } else if (subTag === 'VP8 ' || subTag === 'VP8L') {
        if (isAnimated || staticBitstreamCount > 0) {
          return { ok: false, reason: 'format' };
        }
        const parsed = subTag === 'VP8 '
          ? inspectWebpVp8Payload(data, subPayload, subSize)
          : inspectWebpVp8lPayload(data, subPayload, subSize);
        if (!parsed.ok) {
          return parsed;
        }
        if (
          parsed.width > canvasW
          || parsed.height > canvasH
          || parsed.width > MAX_EMOJI_DIMENSION
          || parsed.height > MAX_EMOJI_DIMENSION
        ) {
          return { ok: false, reason: 'dimensions' };
        }
        staticBitstreamCount += 1;
      }

      offset = subPayload + subSize + (subSize & 1);
    }

    if (offset < riffEnd) {
      return { ok: false, reason: 'format' };
    }
    if (isAnimated) {
      if (anmfCount < 1) {
        return { ok: false, reason: 'format' };
      }
    } else if (staticBitstreamCount < 1) {
      return { ok: false, reason: 'format' };
    }

    const frames = Math.max(1, anmfCount);
    if (exceedsFrameBudget(maxFrameW, maxFrameH, frames)) {
      return { ok: false, reason: 'frames' };
    }
    return { ok: true, extension: 'webp', contentType: 'image/webp', width: canvasW, height: canvasH, frames };
  }

  return { ok: false, reason: 'format' };
}

/** Raster image magic-byte signatures shared across upload validators. */
export function detectRasterImage(data: Buffer): RasterImageSignature | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE))
    return { extension: 'png', contentType: 'image/png' };
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return { extension: 'jpg', contentType: 'image/jpeg' };
  if (data.length >= 6 && (data.toString('latin1', 0, 6) === 'GIF87a' || data.toString('latin1', 0, 6) === 'GIF89a'))
    return { extension: 'gif', contentType: 'image/gif' };
  if (
    data.length >= 16
    && data.toString('latin1', 0, 4) === 'RIFF'
    && data.toString('latin1', 8, 12) === 'WEBP'
    && ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('latin1', 12, 16))
  )
    return { extension: 'webp', contentType: 'image/webp' };
  return null;
}

/** Inspect custom emoji binary headers for format, dimensions, and animation frame limits. */
export function inspectEmojiImage(data: Buffer): EmojiImageInspection {
  const sig = detectRasterImage(data);
  if (!sig) {
    return { ok: false, reason: 'format' };
  }
  switch (sig.extension) {
    case 'png':
      return inspectPngImage(data);
    case 'jpg':
      return inspectJpegImage(data);
    case 'gif':
      return inspectGifImage(data);
    case 'webp':
      return inspectWebpImage(data);
  }
}

/** Validated custom emoji image metadata shared by uploads and file delivery. */
export function detectEmojiImage(data: Buffer): DetectedEmojiImage | null {
  const inspected = inspectEmojiImage(data);
  if (!inspected.ok) {
    return null;
  }
  return {
    extension: inspected.extension,
    contentType: inspected.contentType,
    width: inspected.width,
    height: inspected.height,
    frames: inspected.frames,
  };
}

/** Only a single legacy UUID filename stored by Deft can identify a disk file. */
export function emojiStoredFilename(imageUrl: string): string | null {
  const match = /^\/api\/files\/emoji\/([0-9a-f-]{36}\.[a-zA-Z0-9]+)$/.exec(imageUrl);
  return match?.[1] ?? null;
}
