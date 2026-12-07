// Bounded raster image header inspection, XML 1.0 text safety, and safe
// download Content-Disposition formatting for Lane IMPEX.
//
// Council findings addressed:
// - Sol #3 / Opus Med / Neon Edge: processAttachment checks signatures only;
//   we also parse PNG/JPEG/GIF/WebP headers with strict dimension and pixel-count
//   caps (max 16,384 px per side, max 50 MP total) so malformed or pixel-bomb
//   images are rejected before embedding or storing.
// - Neon Edge: strip XML 1.0 illegal control characters and lone UTF-16
//   surrogates before handing strings to `docx` so Word never rejects output.
// - Opus Med / Neon Edge: RFC 5987 Content-Disposition with ASCII fallback and
//   UTF-8 filename*, stripping CR/LF/quotes/control chars.
import { processAttachment } from './attachment-processor.js';

export const MAX_IMAGE_DIMENSION_PX = 16_384;
export const MAX_IMAGE_PIXELS = 50_000_000;

export type RasterMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type DocxImageFormat = 'png' | 'jpg' | 'gif';

export type InspectedRasterImage = {
  mimeType: RasterMimeType;
  extension: '.png' | '.jpg' | '.gif' | '.webp';
  docxType: DocxImageFormat | null;
  width: number;
  height: number;
  contentSha256: string;
};

const MIME_TO_EXT: Record<RasterMimeType, '.png' | '.jpg' | '.gif' | '.webp'> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const MIME_TO_DOCX: Record<RasterMimeType, DocxImageFormat | null> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': null,
};

function readU16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readU24LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
}

/** Parse PNG IHDR width and height. Returns null on malformed header. */
function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  // 8-byte PNG signature + 4-byte length + 4-byte "IHDR" + 4-byte width + 4-byte height = 24 bytes
  if (bytes.byteLength < 24) return null;
  if (
    bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52
  ) {
    return null;
  }
  return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
}

/** Parse GIF logical screen descriptor dimensions. */
function parseGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 10) return null;
  // GIF87a or GIF89a
  if (
    bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x38
    || (bytes[4] !== 0x37 && bytes[4] !== 0x39) || bytes[5] !== 0x61
  ) {
    return null;
  }
  return { width: readU16LE(bytes, 6), height: readU16LE(bytes, 8) };
}

/** Parse JPEG SOF marker dimensions with a strictly bounded segment scan. */
function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  const maxSegments = 512;
  for (let steps = 0; steps < maxSegments && offset + 1 < bytes.byteLength; steps += 1) {
    // Skip any padding 0xFF fill bytes (bounded)
    let fill = 0;
    while (offset < bytes.byteLength && bytes[offset] === 0xff && fill < 64) {
      offset += 1;
      fill += 1;
    }
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0xd9) return null;
      continue;
    }
    if (marker === 0xda) return null; // SOS: image data begins before any SOF
    if (offset + 2 > bytes.byteLength) return null;
    const segmentLength = readU16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7 || offset + 7 > bytes.byteLength) return null;
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

/** Parse WebP VP8 / VP8L / VP8X dimensions. */
function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  const chunkTag = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunkTag === 'VP8X') {
    const width = 1 + readU24LE(bytes, 24);
    const height = 1 + readU24LE(bytes, 27);
    return { width, height };
  }
  if (chunkTag === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return { width, height };
  }
  if (chunkTag === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = readU16LE(bytes, 26) & 0x3fff;
    const height = readU16LE(bytes, 28) & 0x3fff;
    return { width, height };
  }
  return null;
}

/** Inspect raster dimensions for PNG, JPEG, GIF, or WebP and validate bounds. */
export function parseRasterDimensions(mimeType: RasterMimeType, bytes: Uint8Array): { width: number; height: number } | null {
  let dims: { width: number; height: number } | null = null;
  if (mimeType === 'image/png') dims = parsePngDimensions(bytes);
  else if (mimeType === 'image/jpeg') dims = parseJpegDimensions(bytes);
  else if (mimeType === 'image/gif') dims = parseGifDimensions(bytes);
  else if (mimeType === 'image/webp') dims = parseWebpDimensions(bytes);
  if (!dims) return null;
  if (
    !Number.isSafeInteger(dims.width) || !Number.isSafeInteger(dims.height)
    || dims.width < 1 || dims.height < 1
    || dims.width > MAX_IMAGE_DIMENSION_PX || dims.height > MAX_IMAGE_DIMENSION_PX
    || dims.width * dims.height > MAX_IMAGE_PIXELS
  ) {
    return null;
  }
  return dims;
}

function isRasterMimeType(mime: string): mime is RasterMimeType {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp';
}

/**
 * Validates that `bytes` is a safe, bounded raster image (PNG, JPEG, GIF, or WebP)
 * with valid dimensions. Calls `processAttachment` with empty `declaredMimeType` so
 * mismatched extensions (e.g. a JPEG named `.png`) are detected from content rather
 * than mis-blocked, while executables/SVGs/HTML remain blocked.
 */
export function inspectRasterImage(filename: string, bytes: Uint8Array): InspectedRasterImage | null {
  if (bytes.byteLength === 0) return null;
  const safeName = filename.replace(/[^\w.\-]/g, '_') || 'image';
  // Strip active extensions so magic-byte detection governs real raster bytes;
  // processAttachment still blocks active content headers (<!doctype, <svg, etc.).
  const result = processAttachment({
    filename: safeName.replace(/\.(?:svg|html|htm|exe|bat|cmd|com|dll|msi|ps1|scr|docm|xlsm|pptm|xltm)$/i, '.bin'),
    declaredMimeType: '',
    bytes,
  });
  if (result.status !== 'ready' || result.kind !== 'image' || !isRasterMimeType(result.detectedMimeType)) {
    return null;
  }
  const dims = parseRasterDimensions(result.detectedMimeType, bytes);
  if (!dims) return null;
  return {
    mimeType: result.detectedMimeType,
    extension: MIME_TO_EXT[result.detectedMimeType],
    docxType: MIME_TO_DOCX[result.detectedMimeType],
    width: dims.width,
    height: dims.height,
    contentSha256: result.contentSha256,
  };
}

/** Scale pixel dimensions proportionally to fit inside `maxWidth` × `maxHeight`. */
export function scaleImageDimensions(
  width: number,
  height: number,
  maxWidth = 580,
  maxHeight = 720,
): { width: number; height: number } {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Strips XML 1.0 illegal control characters and lone UTF-16 surrogates so
 * generated OOXML `.docx` files always open cleanly in Word and LibreOffice.
 */
export function sanitizeXmlText(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    // Valid ASCII whitespace: TAB (0x09), LF (0x0A), CR (0x0D)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0xfffe || code === 0xffff) continue;
    // Surrogate pairs
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < input.length) {
        const low = input.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          out += input[i]! + input[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue; // Drop lone high surrogate
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue; // Drop lone low surrogate
    out += input[i]!;
  }
  return out;
}

/** Removes unpaired UTF-16 surrogates without relying on ES2024 `String.prototype.toWellFormed`. */
function stripLoneSurrogates(str: string): string {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += str[i]! + str[i + 1]!;
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += str[i]!;
  }
  return out;
}

/** Truncates `str` to at most `maxUnits` UTF-16 code units without splitting surrogate pairs, and strips lone surrogates. */
function truncateWellFormed(str: string, maxUnits: number): string {
  const wellFormed = stripLoneSurrogates(str);
  if (wellFormed.length <= maxUnits) return wellFormed;
  let end = maxUnits;
  if (end > 0) {
    const code = wellFormed.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return wellFormed.slice(0, end);
}

/**
 * Builds an RFC 5987 `Content-Disposition: attachment` header value with an
 * ASCII-safe fallback and UTF-8 `filename*`. Strips CR/LF/quotes/slashes and
 * handles surrogate boundaries safely so `encodeURIComponent` never throws.
 */
export function contentDispositionAttachment(title: string, extension: string): string {
  const ext = extension.startsWith('.') ? extension : `.${extension}`;
  const sanitized = stripLoneSurrogates(title)
    .replace(/[\r\n\t\x00-\x1f\x7f"\\/:*?<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleaned = truncateWellFormed(sanitized, 120).trim() || 'Untitled';
  const asciiBase = cleaned
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/["\\;]/g, '')
    .trim()
    .slice(0, 100) || 'document';
  const utf8Name = `${cleaned}${ext}`;
  const encoded = encodeURIComponent(utf8Name)
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiBase}${ext}"; filename*=UTF-8''${encoded}`;
}
