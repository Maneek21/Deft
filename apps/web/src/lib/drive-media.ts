// Which files in a drive the file page plays (components/drive/media-player.tsx),
// and as what. The name only decides whether Play is offered; the type a Blob is
// given comes from the file's own bytes and this fixed list. A file with no type
// here is never handed to the browser as media.

import type { DriveFileDto } from './drive-files';

export type DriveMediaType = 'video/mp4' | 'video/quicktime' | 'video/webm' | 'audio/mp4' | 'audio/webm' | 'audio/mpeg' | 'audio/ogg' | 'audio/wav';

/** Above this a phone is told to download the file instead; it can still play it. */
export const PHONE_MEDIA_BYTES = 25 * 1024 * 1024;

const PLAYABLE_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'mp3', 'm4a', 'wav', 'ogg']);

/** Whether the file page offers Play, before any byte is loaded. */
export function mayBePlayable(file: Pick<DriveFileDto, 'name' | 'download_only'>): boolean {
  const dot = file.name.lastIndexOf('.');
  return !file.download_only && dot > 0 && PLAYABLE_EXTENSIONS.has(file.name.slice(dot + 1).toLowerCase());
}

// The `ftyp` box also starts HEIC and AVIF pictures, so its brands are listed. A maker's own
// brand (a camera's) counts when the file says it is also one of the general MP4 ones.
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'M4VH', 'M4VP', 'MSNV']);
const GENERAL_MP4_BRANDS = new Set(['isom', 'mp41', 'mp42']);
const M4A_BRANDS = new Set(['M4A ', 'M4B ']);
const PICTURE_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis']);

const HEAD_BYTES = 4096;
/** How far into a WebM its codec names are looked for. */
const WEBM_BYTES = 64 * 1024;
/** The most read of an MP4 or MOV to tell what it is. */
const MP4_BYTES = 8 * 1024 * 1024;
const PIECE_BYTES = 64 * 1024;
/** A track's handler for a picture: `hdlr`, 8 bytes, `vide`. */
const PICTURE_HANDLER = /hdlr[^]{8}vide/;
const PICTURE_HANDLER_BYTES = 16;
/** The most boxes looked at for `moov`: a real file has a handful before it. */
const MAX_BOXES = 1000;
const latin1 = async (blob: Blob, start: number, end: number): Promise<string> => {
  const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += HEAD_BYTES) text += String.fromCharCode(...bytes.subarray(i, i + HEAD_BYTES));
  return text;
};
const uint32 = (text: string, at: number) => ((text.charCodeAt(at) << 24) | (text.charCodeAt(at + 1) << 16) | (text.charCodeAt(at + 2) << 8) | text.charCodeAt(at + 3)) >>> 0;

/** Whether an MP4 or MOV has a picture: a track whose handler is `vide`, in its `moov` box. True when that can't be read, or only by reading more than MP4_BYTES. */
async function hasPicture(blob: Blob): Promise<boolean> {
  let left = MP4_BYTES - HEAD_BYTES; // the first bytes are read already
  for (let at = 0, boxes = 0; at + 8 <= blob.size && boxes < MAX_BOXES; boxes += 1) {
    const head = await latin1(blob, at, at + 16);
    left -= head.length;
    let size = uint32(head, 0);
    let smallest = 8;
    if (size === 1 && head.length === 16) {
      size = uint32(head, 8) * 2 ** 32 + uint32(head, 12);
      smallest = 16;
    } else if (size === 0) size = blob.size - at;
    if (size < smallest) return true;
    if (head.slice(4, 8) === 'moov') {
      // In pieces that overlap, so a handler across two of them is found.
      for (const end = Math.min(at + size, blob.size); at < end; at += PIECE_BYTES) {
        const piece = Math.min(PIECE_BYTES + PICTURE_HANDLER_BYTES - 1, end - at);
        if (piece > left) return true;
        left -= piece;
        if (PICTURE_HANDLER.test(await latin1(blob, at, at + piece))) return true;
      }
      return false;
    }
    at += size;
  }
  return true;
}

/** An ID3 tag's 10 bytes: "ID3", its version and revision, flags, and a size of four 7-bit bytes. */
const ID3_HEADER = /^ID3[\0-\xfe]{2}[^][\0-\x7f]{4}/;

/** An MP3 frame's first bytes: its sync, MPEG version, layer III, and a bitrate and sample rate that exist. */
function isMp3Frame(head: string): boolean {
  const [a = 0, b = 0, c = 0] = [head.charCodeAt(0), head.charCodeAt(1), head.charCodeAt(2)];
  return a === 0xff && (b & 0xe0) === 0xe0 && (b & 0x18) !== 0x08 && (b & 0x06) === 0x02
    && (c & 0xf0) !== 0xf0 && (c & 0xf0) !== 0 && (c & 0x0c) !== 0x0c;
}

/** What a file is, from its bytes; null when it is none of the listed types. */
export async function mediaTypeOf(blob: Blob): Promise<DriveMediaType | null> {
  const head = await latin1(blob, 0, HEAD_BYTES);
  if (head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8, 12);
    if (M4A_BRANDS.has(brand)) return 'audio/mp4';
    if (PICTURE_BRANDS.has(brand)) return null;
    const others = head.slice(16, Math.min(uint32(head, 0), HEAD_BYTES)).match(/[^]{4}/g) ?? [];
    const type = brand === 'qt  ' ? 'video/quicktime' : MP4_BRANDS.has(brand) || others.some((other) => GENERAL_MP4_BRANDS.has(other)) ? 'video/mp4' : null;
    if (!type) return null;
    return await hasPicture(blob) ? type : 'audio/mp4';
  }
  // WebM and Matroska begin alike; the DocType (0x4282, then its length) tells them apart.
  if (head.startsWith('\x1a\x45\xdf\xa3')) {
    if (!/\x42\x82\x84webm/.test(head.slice(0, 64))) return null;
    // A sound track can come first with a long header of its own, so a name of sound alone in the first bytes decides nothing.
    const start = await latin1(blob, 0, WEBM_BYTES);
    return /A_(OPUS|VORBIS)/.test(start) && !/V_(VP8|VP9|AV1)/.test(start) ? 'audio/webm' : 'video/webm';
  }
  if (head.startsWith('OggS\0')) return head.includes('\x80theora') ? null : 'audio/ogg';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (ID3_HEADER.test(head) || isMp3Frame(head)) return 'audio/mpeg';
  return null;
}
