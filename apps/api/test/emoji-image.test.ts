import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_EMOJI_DECODED_PIXELS,
  MAX_EMOJI_DIMENSION,
  MAX_EMOJI_FRAMES,
  detectEmojiImage,
  detectRasterImage,
  inspectEmojiImage,
} from '../src/lib/emoji-image.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.write(type, 4, 4, 'latin1');
  const crc = Buffer.alloc(4);
  return Buffer.concat([header, payload, crc]);
}

function makePng(
  width: number,
  height: number,
  extraChunks: Buffer[] = [],
  includeIend = true,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const parts = [PNG_SIG, pngChunk('IHDR', ihdr), ...extraChunks];
  if (includeIend) parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function makeApng(
  width: number,
  height: number,
  acTLFrames: number,
  fcTLSpecs: Array<{ width: number; height: number; xOffset?: number; yOffset?: number }>,
): Buffer {
  const acTL = Buffer.alloc(8);
  acTL.writeUInt32BE(acTLFrames, 0);
  acTL.writeUInt32BE(0, 4);
  const chunks: Buffer[] = [pngChunk('acTL', acTL)];
  fcTLSpecs.forEach((spec, idx) => {
    const fcTL = Buffer.alloc(26);
    fcTL.writeUInt32BE(idx, 0);
    fcTL.writeUInt32BE(spec.width, 4);
    fcTL.writeUInt32BE(spec.height, 8);
    fcTL.writeUInt32BE(spec.xOffset ?? 0, 12);
    fcTL.writeUInt32BE(spec.yOffset ?? 0, 16);
    chunks.push(pngChunk('fcTL', fcTL));
  });
  return makePng(width, height, chunks);
}

function makeJpeg(
  width: number,
  height: number,
  options: { sofMarker?: number; extraPrefix?: Buffer } = {},
): Buffer {
  const sofMarker = options.sofMarker ?? 0xc0;
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = sofMarker;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1; // components
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    options.extraPrefix ?? app0,
    sof,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeGifAppExtension(identifier: string, subBlocks: number[]): Buffer {
  const idBytes = Buffer.from(identifier, 'latin1');
  return Buffer.from([0x21, 0xff, idBytes.length, ...idBytes, ...subBlocks]);
}

function makeGif(
  width: number,
  height: number,
  options: {
    version?: 'GIF87a' | 'GIF89a';
    gctSizeCode?: number;
    frames?: Array<{ left?: number; top?: number; width: number; height: number; lctSizeCode?: number }>;
    includeExtensions?: boolean;
    preFrameExtensions?: Buffer[];
    postFrameExtensions?: Buffer[];
    includeTrailer?: boolean;
  } = {},
): Buffer {
  const version = options.version ?? 'GIF89a';
  const frames = options.frames ?? [{ width: Math.max(1, width), height: Math.max(1, height) }];
  const parts: Buffer[] = [];

  const header = Buffer.alloc(13);
  header.write(version, 0, 6, 'latin1');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  if (options.gctSizeCode !== undefined) {
    header[10] = 0x80 | (options.gctSizeCode & 0x07);
    parts.push(header, Buffer.alloc(3 * (1 << ((options.gctSizeCode & 0x07) + 1))));
  } else {
    parts.push(header);
  }

  if (options.includeExtensions) {
    // Application extension (NETSCAPE2.0) + Graphic Control Extension
    parts.push(makeGifAppExtension('NETSCAPE2.0', [0x03, 0x01, 0x00, 0x00, 0x00]));
  }
  if (options.preFrameExtensions) {
    parts.push(...options.preFrameExtensions);
  }

  for (const frame of frames) {
    if (options.includeExtensions) {
      parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00]));
    }
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(frame.left ?? 0, 1);
    desc.writeUInt16LE(frame.top ?? 0, 3);
    desc.writeUInt16LE(frame.width, 5);
    desc.writeUInt16LE(frame.height, 7);
    if (frame.lctSizeCode !== undefined) {
      desc[9] = 0x80 | (frame.lctSizeCode & 0x07);
      parts.push(desc, Buffer.alloc(3 * (1 << ((frame.lctSizeCode & 0x07) + 1))));
    } else {
      parts.push(desc);
    }
    parts.push(Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]));
  }

  if (options.postFrameExtensions) {
    parts.push(...options.postFrameExtensions);
  }

  if (options.includeTrailer !== false) {
    parts.push(Buffer.from([0x3b]));
  }
  return Buffer.concat(parts);
}

function writeU24LE(buf: Buffer, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

function makeWebpChunk(tag: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(tag, 0, 4, 'latin1');
  header.writeUInt32LE(payload.length, 4);
  return payload.length % 2 === 1
    ? Buffer.concat([header, payload, Buffer.from([0])])
    : Buffer.concat([header, payload]);
}

function wrapRiffWebp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

// Encoded bitstream bodies from valid 1x1 lossy VP8 and lossless VP8L WebP frames.
const VP8_FRAME_TAG = Buffer.from([0xd0, 0x01, 0x00]);
const VP8_ENCODED_DATA = Buffer.from(
  '01402625a00274ba01f80003b000fef2eb7ffcd815cd73eff7ffd2e0fd2e0fd2e0ffd2900000',
  'hex',
);
const VP8L_ENCODED_DATA = Buffer.from('0710fd8ffe0722a2ff01', 'hex');

function makeVp8Payload(width: number, height: number, encodedData: Buffer = VP8_ENCODED_DATA): Buffer {
  const header = Buffer.alloc(10);
  VP8_FRAME_TAG.copy(header, 0);
  header[3] = 0x9d;
  header[4] = 0x01;
  header[5] = 0x2a;
  header.writeUInt16LE(width & 0x3fff, 6);
  header.writeUInt16LE(height & 0x3fff, 8);
  return Buffer.concat([header, encodedData]);
}

function makeVp8lPayload(width: number, height: number, encodedData: Buffer = VP8L_ENCODED_DATA): Buffer {
  const header = Buffer.alloc(5);
  header[0] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  header.writeUInt32LE(packed >>> 0, 1);
  return Buffer.concat([header, encodedData]);
}

function makeWebpVp8(width: number, height: number, encodedData: Buffer = VP8_ENCODED_DATA): Buffer {
  return wrapRiffWebp([makeWebpChunk('VP8 ', makeVp8Payload(width, height, encodedData))]);
}

function makeWebpVp8l(width: number, height: number, encodedData: Buffer = VP8L_ENCODED_DATA): Buffer {
  return wrapRiffWebp([makeWebpChunk('VP8L', makeVp8lPayload(width, height, encodedData))]);
}

type WebpVp8xBitstreamSpec = {
  codec: 'VP8 ' | 'VP8L';
  width: number;
  height: number;
  encodedData?: Buffer;
};

type WebpVp8xFrameSpec = {
  x?: number;
  y?: number;
  width: number;
  height: number;
  bitstream?: WebpVp8xBitstreamSpec | null;
  includeAlpha?: boolean;
};

function makeWebpVp8x(
  width: number,
  height: number,
  options: {
    animated?: boolean;
    frames?: WebpVp8xFrameSpec[];
    staticBitstream?: WebpVp8xBitstreamSpec | null;
  } = {},
): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = options.animated ? 0x02 : 0x00;
  writeU24LE(vp8x, 4, width - 1);
  writeU24LE(vp8x, 7, height - 1);
  const chunks: Buffer[] = [makeWebpChunk('VP8X', vp8x)];
  if (options.animated) {
    chunks.push(makeWebpChunk('ANIM', Buffer.alloc(6)));
    for (const frame of options.frames ?? []) {
      const anmfHeader = Buffer.alloc(16);
      writeU24LE(anmfHeader, 0, Math.floor((frame.x ?? 0) / 2));
      writeU24LE(anmfHeader, 3, Math.floor((frame.y ?? 0) / 2));
      writeU24LE(anmfHeader, 6, frame.width - 1);
      writeU24LE(anmfHeader, 9, frame.height - 1);
      const subChunks: Buffer[] = [];
      if (frame.includeAlpha) {
        subChunks.push(makeWebpChunk('ALPH', Buffer.from([0x00, 0x00])));
      }
      if (frame.bitstream !== null) {
        const spec = frame.bitstream ?? {
          codec: 'VP8L' as const,
          width: Math.min(Math.max(1, frame.width), 16_384),
          height: Math.min(Math.max(1, frame.height), 16_384),
        };
        subChunks.push(
          makeWebpChunk(
            spec.codec,
            spec.codec === 'VP8 '
              ? makeVp8Payload(spec.width, spec.height, spec.encodedData)
              : makeVp8lPayload(spec.width, spec.height, spec.encodedData),
          ),
        );
      }
      chunks.push(makeWebpChunk('ANMF', Buffer.concat([anmfHeader, ...subChunks])));
    }
  } else if (options.staticBitstream !== null) {
    const spec = options.staticBitstream ?? {
      codec: 'VP8L' as const,
      width: Math.min(Math.max(1, width), 16_384),
      height: Math.min(Math.max(1, height), 16_384),
    };
    chunks.push(
      makeWebpChunk(
        spec.codec,
        spec.codec === 'VP8 '
          ? makeVp8Payload(spec.width, spec.height, spec.encodedData)
          : makeVp8lPayload(spec.width, spec.height, spec.encodedData),
      ),
    );
  }
  return wrapRiffWebp(chunks);
}

test('accepts 1x1 and 1024x1024 static images across PNG, JPEG, GIF, and all WebP variants', () => {
  assert.equal(MAX_EMOJI_DIMENSION, 1024);
  assert.equal(MAX_EMOJI_FRAMES, 128);
  assert.equal(MAX_EMOJI_DECODED_PIXELS, 4_194_304);

  const cases: Array<[string, Buffer, string, string, number, number]> = [
    ['png 1x1', makePng(1, 1), 'png', 'image/png', 1, 1],
    ['png 1024x1024', makePng(1024, 1024), 'png', 'image/png', 1024, 1024],
    ['jpeg 1x1', makeJpeg(1, 1), 'jpg', 'image/jpeg', 1, 1],
    ['jpeg 1024x1024 progressive', makeJpeg(1024, 1024, { sofMarker: 0xc2 }), 'jpg', 'image/jpeg', 1024, 1024],
    ['gif87a 1x1', makeGif(1, 1, { version: 'GIF87a' }), 'gif', 'image/gif', 1, 1],
    ['gif89a 1024x1024 with tables+ext', makeGif(1024, 1024, { gctSizeCode: 2, includeExtensions: true, frames: [{ width: 1024, height: 1024, lctSizeCode: 1 }] }), 'gif', 'image/gif', 1024, 1024],
    ['gif89a ANIMEXTS1.0, plain text, comment, and other 11-byte app ext', makeGif(16, 16, {
      preFrameExtensions: [
        makeGifAppExtension('ANIMEXTS1.0', [0x03, 0x01, 0x00, 0x00, 0x00]),
        makeGifAppExtension('XMP DataXMP', [0x02, 0x3c, 0x3e, 0x00]),
        Buffer.from([0x21, 0x01, 0x0c, ...Buffer.alloc(12), 0x02, 0x48, 0x69, 0x00]),
        Buffer.from([0x21, 0xfe, 0x04, ...Buffer.from('note', 'latin1'), 0x00]),
      ],
    }), 'gif', 'image/gif', 16, 16],
    ['gif89a offset within 1024', makeGif(64, 64, { frames: [{ left: 32, top: 32, width: 32, height: 32 }] }), 'gif', 'image/gif', 64, 64],
    ['gif89a offset reaching 1024 edge', makeGif(16, 16, { frames: [{ left: 1008, top: 1008, width: 16, height: 16 }] }), 'gif', 'image/gif', 1024, 1024],
    ['gif89a clean block-boundary EOF without 0x3b trailer', makeGif(16, 16, { includeTrailer: false }), 'gif', 'image/gif', 16, 16],
    ['webp vp8 1x1', makeWebpVp8(1, 1), 'webp', 'image/webp', 1, 1],
    ['webp vp8 1024x1024', makeWebpVp8(1024, 1024), 'webp', 'image/webp', 1024, 1024],
    ['webp vp8l 1x1', makeWebpVp8l(1, 1), 'webp', 'image/webp', 1, 1],
    ['webp vp8l 1024x1024', makeWebpVp8l(1024, 1024), 'webp', 'image/webp', 1024, 1024],
    ['webp vp8x 1x1 with vp8l', makeWebpVp8x(1, 1), 'webp', 'image/webp', 1, 1],
    ['webp vp8x 64x64 with vp8', makeWebpVp8x(64, 64, { staticBitstream: { codec: 'VP8 ', width: 64, height: 64 } }), 'webp', 'image/webp', 64, 64],
    ['webp vp8x 1024x1024 with vp8l', makeWebpVp8x(1024, 1024), 'webp', 'image/webp', 1024, 1024],
  ];

  for (const [label, buf, ext, contentType, width, height] of cases) {
    assert.deepEqual(
      inspectEmojiImage(buf),
      { ok: true, extension: ext, contentType, width, height, frames: 1 },
      label,
    );
    assert.deepEqual(
      detectEmojiImage(buf),
      { extension: ext, contentType, width, height, frames: 1 },
      label,
    );
  }
});

test('refuses oversized and zero dimensions across PNG, JPEG, GIF, and all WebP variants', () => {
  const oversized: Array<[string, Buffer]> = [
    ['png 1025x16', makePng(1025, 16)],
    ['png 16x1025', makePng(16, 1025)],
    ['png 20000x20000', makePng(20_000, 20_000)],
    ['jpeg 1025x16', makeJpeg(1025, 16)],
    ['jpeg 16x1025', makeJpeg(16, 1025)],
    ['jpeg 20000x20000', makeJpeg(20_000, 20_000)],
    ['gif 1025x16', makeGif(1025, 16, { frames: [{ width: 16, height: 16 }] })],
    ['gif 16x1025', makeGif(16, 1025, { frames: [{ width: 16, height: 16 }] })],
    ['gif 20000x20000', makeGif(20_000, 20_000, { frames: [{ width: 16, height: 16 }] })],
    ['gif oversized frame descriptor', makeGif(64, 64, { frames: [{ width: 1025, height: 16 }] })],
    ['gif offset left+width > 1024', makeGif(64, 64, { frames: [{ left: 1009, top: 0, width: 16, height: 16 }] })],
    ['gif offset top+height > 1024', makeGif(64, 64, { frames: [{ left: 0, top: 1009, width: 16, height: 16 }] })],
    ['gif 16x16 screen with 16x16 frame at (16368, 16368)', makeGif(16, 16, { frames: [{ left: 16_368, top: 16_368, width: 16, height: 16 }] })],
    ['webp vp8 1025x16', makeWebpVp8(1025, 16)],
    ['webp vp8 16x1025', makeWebpVp8(16, 1025)],
    ['webp vp8 16383x16383', makeWebpVp8(16_383, 16_383)],
    ['webp vp8l 1025x16', makeWebpVp8l(1025, 16)],
    ['webp vp8l 16x1025', makeWebpVp8l(16, 1025)],
    ['webp vp8l 16384x16384', makeWebpVp8l(16_384, 16_384)],
    ['webp vp8x 1025x16', makeWebpVp8x(1025, 16)],
    ['webp vp8x 16x1025', makeWebpVp8x(16, 1025)],
    ['webp vp8x 20000x20000', makeWebpVp8x(20_000, 20_000)],
    ['webp vp8x oversized inner vp8 bitstream', makeWebpVp8x(64, 64, { staticBitstream: { codec: 'VP8 ', width: 1025, height: 16 } })],
    ['webp vp8x oversized inner vp8l bitstream', makeWebpVp8x(64, 64, { staticBitstream: { codec: 'VP8L', width: 16, height: 1025 } })],
    ['webp vp8x mismatched inner vp8 exceeding canvas', makeWebpVp8x(16, 16, { staticBitstream: { codec: 'VP8 ', width: 64, height: 16 } })],
    ['webp vp8x mismatched inner vp8l exceeding canvas', makeWebpVp8x(16, 16, { staticBitstream: { codec: 'VP8L', width: 16, height: 64 } })],
    ['webp anmf oversized frame', makeWebpVp8x(64, 64, { animated: true, frames: [{ width: 1025, height: 16 }] })],
    ['webp anmf x offset out of canvas bounds', makeWebpVp8x(64, 64, { animated: true, frames: [{ x: 56, y: 0, width: 16, height: 16 }] })],
    ['webp anmf y offset out of canvas bounds', makeWebpVp8x(64, 64, { animated: true, frames: [{ x: 0, y: 56, width: 16, height: 16 }] })],
    ['webp anmf offset past 1024', makeWebpVp8x(1024, 1024, { animated: true, frames: [{ x: 1016, y: 0, width: 16, height: 16 }] })],
    ['webp anmf inner bitstream exceeding frame bounds', makeWebpVp8x(64, 64, { animated: true, frames: [{ x: 0, y: 0, width: 16, height: 16, bitstream: { codec: 'VP8L', width: 32, height: 16 } }] })],
    ['webp anmf inner vp8 exceeding 1024', makeWebpVp8x(64, 64, { animated: true, frames: [{ x: 0, y: 0, width: 64, height: 64, bitstream: { codec: 'VP8 ', width: 1025, height: 16 } }] })],
    ['apng fctl oversized frame', makeApng(64, 64, 1, [{ width: 1025, height: 16 }])],
    ['apng fctl xOffset out of bounds', makeApng(64, 64, 1, [{ width: 32, height: 32, xOffset: 48, yOffset: 0 }])],
    ['apng fctl yOffset out of bounds', makeApng(64, 64, 1, [{ width: 32, height: 32, xOffset: 0, yOffset: 48 }])],
    ['apng fctl offset past 1024', makeApng(64, 64, 1, [{ width: 16, height: 16, xOffset: 1020, yOffset: 0 }])],
  ];

  for (const [label, buf] of oversized) {
    assert.deepEqual(inspectEmojiImage(buf), { ok: false, reason: 'dimensions' }, label);
    assert.equal(detectEmojiImage(buf), null, label);
  }

  const zeroDim: Array<[string, Buffer]> = [
    ['png 0x16', makePng(0, 16)],
    ['png 16x0', makePng(16, 0)],
    ['jpeg 0x16', makeJpeg(0, 16)],
    ['jpeg 16x0', makeJpeg(16, 0)],
    ['gif 0x16', makeGif(0, 16, { frames: [{ width: 16, height: 16 }] })],
    ['gif frame 0x16', makeGif(16, 16, { frames: [{ width: 0, height: 16 }] })],
    ['webp vp8 0x16', makeWebpVp8(0, 16)],
    ['apng fctl 0x16', makeApng(16, 16, 1, [{ width: 0, height: 16 }])],
  ];

  for (const [label, buf] of zeroDim) {
    const result = inspectEmojiImage(buf);
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.ok(result.reason === 'format' || result.reason === 'dimensions', `${label}: ${result.reason}`);
    }
    assert.equal(detectEmojiImage(buf), null, label);
  }
});

test('enforces animation frame count and decoded pixel budget across GIF, APNG, and animated WebP', () => {
  const allowed: Array<[string, Buffer, number]> = [
    ['gif 64x64x24', makeGif(64, 64, { includeExtensions: true, frames: Array.from({ length: 24 }, () => ({ width: 64, height: 64 })) }), 24],
    ['gif 1024x1024x4', makeGif(1024, 1024, { frames: Array.from({ length: 4 }, () => ({ width: 1024, height: 1024 })) }), 4],
    ['gif 128x128x128', makeGif(128, 128, { frames: Array.from({ length: 128 }, () => ({ width: 128, height: 128 })) }), 128],
    ['apng 64x64x24', makeApng(64, 64, 24, Array.from({ length: 24 }, () => ({ width: 64, height: 64 }))), 24],
    ['apng 64x64 valid fcTL offsets', makeApng(64, 64, 2, [{ width: 32, height: 32, xOffset: 0, yOffset: 0 }, { width: 32, height: 32, xOffset: 32, yOffset: 32 }]), 2],
    ['apng 256x256x64', makeApng(256, 256, 64, Array.from({ length: 64 }, () => ({ width: 256, height: 256 }))), 64],
    ['webp 64x64x24', makeWebpVp8x(64, 64, { animated: true, frames: Array.from({ length: 24 }, () => ({ width: 64, height: 64 })) }), 24],
    ['webp 64x64 animated vp8 with alpha and offset', makeWebpVp8x(64, 64, { animated: true, frames: [{ x: 32, y: 32, width: 32, height: 32, includeAlpha: true, bitstream: { codec: 'VP8 ', width: 32, height: 32 } }] }), 1],
    ['webp 1024x1024x4', makeWebpVp8x(1024, 1024, { animated: true, frames: Array.from({ length: 4 }, () => ({ width: 1024, height: 1024 })) }), 4],
  ];

  for (const [label, buf, expectedFrames] of allowed) {
    const inspected = inspectEmojiImage(buf);
    assert.equal(inspected.ok, true, label);
    if (inspected.ok) {
      assert.equal(inspected.frames, expectedFrames, label);
    }
  }

  const refusedFrames: Array<[string, Buffer]> = [
    ['gif 129 frames', makeGif(16, 16, { frames: Array.from({ length: 129 }, () => ({ width: 16, height: 16 })) })],
    ['gif 1024x1024x10 pixel budget exceeded', makeGif(1024, 1024, { frames: Array.from({ length: 10 }, () => ({ width: 1024, height: 1024 })) })],
    ['gif 1024x1024x5 pixel budget exceeded', makeGif(1024, 1024, { frames: Array.from({ length: 5 }, () => ({ width: 1024, height: 1024 })) })],
    ['gif 16x16 screen with 5 frames offset to 1024x1024 edge', makeGif(16, 16, { frames: Array.from({ length: 5 }, () => ({ left: 1008, top: 1008, width: 16, height: 16 })) })],
    ['apng acTL 129 frames', makeApng(16, 16, 129, [{ width: 16, height: 16 }])],
    ['apng fcTL 129 frames', makeApng(16, 16, 2, Array.from({ length: 129 }, () => ({ width: 16, height: 16 })))],
    ['apng 1024x1024x10 pixel budget exceeded', makeApng(1024, 1024, 10, Array.from({ length: 10 }, () => ({ width: 1024, height: 1024 })))],
    ['webp 129 ANMF frames', makeWebpVp8x(16, 16, { animated: true, frames: Array.from({ length: 129 }, () => ({ width: 16, height: 16 })) })],
    ['webp 1024x1024x10 pixel budget exceeded', makeWebpVp8x(1024, 1024, { animated: true, frames: Array.from({ length: 10 }, () => ({ width: 1024, height: 1024 })) })],
    ['gif mismatched canvas 16x16 with 1024x1024x5 frames', makeGif(16, 16, { frames: Array.from({ length: 5 }, () => ({ width: 1024, height: 1024 })) })],
  ];

  for (const [label, buf] of refusedFrames) {
    assert.deepEqual(inspectEmojiImage(buf), { ok: false, reason: 'frames' }, label);
    assert.equal(detectEmojiImage(buf), null, label);
  }
});

test('refuses truncated, malformed, and non-raster payloads with format reason', () => {
  const malformed: Array<[string, Buffer]> = [
    ['empty', Buffer.alloc(0)],
    ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['html', Buffer.from('<html><script>alert(1)</script></html>')],
    ['png signature only', PNG_SIG],
    ['png truncated IHDR', makePng(16, 16).subarray(0, 20)],
    ['png truncated trailing chunk', Buffer.concat([makePng(16, 16, [], false), Buffer.from([0x00, 0x00, 0x00, 0x20, 0x49, 0x44, 0x41, 0x54])])],
    ['apng acTL num_frames=0', makeApng(16, 16, 0, [])],
    ['jpeg header only', Buffer.from('ffd8ffe0', 'hex')],
    ['jpeg SOS before SOF', Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])],
    ['jpeg truncated segment', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x40, 0x01, 0x02])],
    ['gif header only', Buffer.from('GIF89a', 'latin1')],
    ['gif missing image descriptor', makeGif(16, 16, { frames: [] })],
    ['gif truncated mid-image-descriptor', makeGif(16, 16, { includeTrailer: false }).subarray(0, 18)],
    ['gif truncated mid-LZW-sub-block', makeGif(16, 16, { includeTrailer: false }).subarray(0, 26)],
    ['gif truncated mid-extension', Buffer.concat([makeGif(16, 16, { includeTrailer: false }), Buffer.from([0x21, 0xf9, 0x04, 0x00])])],
    ['gif truncated GCT', makeGif(16, 16, { gctSizeCode: 7 }).subarray(0, 20)],
    ['webp header only', Buffer.from('RIFF\x0c\x00\x00\x00WEBPVP8 ', 'latin1')],
    ['webp vp8 bad sync code', (() => { const b = makeWebpVp8(16, 16); b[23] = 0x00; return b; })()],
    ['webp vp8l bad signature byte', (() => { const b = makeWebpVp8l(16, 16); b[20] = 0x00; return b; })()],
    ['webp vp8x metadata-only without bitstream', makeWebpVp8x(16, 16, { staticBitstream: null })],
    ['webp vp8x animated with 0 ANMF chunks', makeWebpVp8x(16, 16, { animated: true, frames: [] })],
    ['webp vp8x animated ANMF missing inner bitstream', makeWebpVp8x(16, 16, { animated: true, frames: [{ width: 16, height: 16, bitstream: null }] })],
    ['webp vp8x non-animated carrying ANMF chunk', (() => { const b = makeWebpVp8x(16, 16, { animated: true, frames: [{ width: 16, height: 16 }] }); b[20] = 0x00; return b; })()],
    ['webp vp8x truncated riff', makeWebpVp8x(16, 16, { animated: true, frames: [{ width: 16, height: 16 }] }).subarray(0, 40)],
    ['webp bare 10-byte vp8 payload', makeWebpVp8(16, 16, Buffer.alloc(0))],
    ['webp bare 5-byte vp8l payload', makeWebpVp8l(16, 16, Buffer.alloc(0))],
    ['webp vp8x static bare 10-byte vp8 payload', makeWebpVp8x(16, 16, { staticBitstream: { codec: 'VP8 ', width: 16, height: 16, encodedData: Buffer.alloc(0) } })],
    ['webp vp8x static bare 5-byte vp8l payload', makeWebpVp8x(16, 16, { staticBitstream: { codec: 'VP8L', width: 16, height: 16, encodedData: Buffer.alloc(0) } })],
    ['webp vp8x anmf bare 10-byte vp8 payload', makeWebpVp8x(16, 16, { animated: true, frames: [{ width: 16, height: 16, bitstream: { codec: 'VP8 ', width: 16, height: 16, encodedData: Buffer.alloc(0) } }] })],
    ['webp vp8x anmf bare 5-byte vp8l payload', makeWebpVp8x(16, 16, { animated: true, frames: [{ width: 16, height: 16, bitstream: { codec: 'VP8L', width: 16, height: 16, encodedData: Buffer.alloc(0) } }] })],
    ['gif NETSCAPE2.0 zero-length data sub-block before frame', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x00])] })],
    ['gif NETSCAPE2.0 zero-length data sub-block before early trailer', makeGif(16, 16, { frames: [], preFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x00])] })],
    ['gif NETSCAPE2.0 zero-length data sub-block after frame before trailer', makeGif(16, 16, { postFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x00])] })],
    ['gif NETSCAPE2.0 1-byte data sub-block', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x01, 0x01, 0x00])] })],
    ['gif NETSCAPE2.0 2-byte data sub-block', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x02, 0x01, 0x00, 0x00])] })],
    ['gif NETSCAPE2.0 trailing 2-byte data sub-block', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.0', [0x03, 0x01, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00])] })],
    ['gif ANIMEXTS1.0 zero-length data sub-block before frame', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('ANIMEXTS1.0', [0x00])] })],
    ['gif ANIMEXTS1.0 zero-length data sub-block before early trailer', makeGif(16, 16, { frames: [], preFrameExtensions: [makeGifAppExtension('ANIMEXTS1.0', [0x00])] })],
    ['gif ANIMEXTS1.0 zero-length data sub-block after frame before trailer', makeGif(16, 16, { postFrameExtensions: [makeGifAppExtension('ANIMEXTS1.0', [0x00])] })],
    ['gif ANIMEXTS1.0 1-byte data sub-block', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('ANIMEXTS1.0', [0x01, 0x01, 0x00])] })],
    ['gif ANIMEXTS1.0 2-byte data sub-block', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('ANIMEXTS1.0', [0x02, 0x01, 0x00, 0x00])] })],
    ['gif GCE length 0', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x00])] })],
    ['gif GCE length 1', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x01, 0x00, 0x00])] })],
    ['gif GCE length 2', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x02, 0x00, 0x00, 0x00])] })],
    ['gif GCE length 3', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x03, 0x00, 0x00, 0x00, 0x00])] })],
    ['gif GCE length 5', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])] })],
    ['gif GCE missing 0x00 terminator (trailing sub-block)', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x01, 0x00, 0x00])] })],
    ['gif GCE missing 0x00 terminator before frame', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00])] })],
    ['gif application extension identifier length 0', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0xff, 0x00])] })],
    ['gif application extension identifier length 10', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.', [0x03, 0x01, 0x00, 0x00, 0x00])] })],
    ['gif application extension identifier length 12', makeGif(16, 16, { preFrameExtensions: [makeGifAppExtension('NETSCAPE2.00', [0x03, 0x01, 0x00, 0x00, 0x00])] })],
    ['gif plain text extension header length 0', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0x01, 0x00])] })],
    ['gif plain text extension header length 11', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0x01, 0x0b, ...Buffer.alloc(11), 0x00])] })],
    ['gif plain text extension header length 13', makeGif(16, 16, { preFrameExtensions: [Buffer.from([0x21, 0x01, 0x0d, ...Buffer.alloc(13), 0x00])] })],
  ];

  for (const [label, buf] of malformed) {
    assert.deepEqual(inspectEmojiImage(buf), { ok: false, reason: 'format' }, label);
    assert.equal(detectEmojiImage(buf), null, label);
  }
});

test('detectRasterImage preserves signature-only detection for non-emoji upload callers', () => {
  assert.deepEqual(detectRasterImage(PNG_SIG), { extension: 'png', contentType: 'image/png' });
  assert.deepEqual(detectRasterImage(Buffer.from('ffd8ffe0', 'hex')), { extension: 'jpg', contentType: 'image/jpeg' });
  assert.deepEqual(detectRasterImage(Buffer.from('GIF89a', 'latin1')), { extension: 'gif', contentType: 'image/gif' });
  assert.deepEqual(detectRasterImage(Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 ', 'latin1')), { extension: 'webp', contentType: 'image/webp' });
  assert.equal(detectRasterImage(Buffer.from('<svg/>')), null);
});
