import assert from 'node:assert/strict';
import test from 'node:test';
import { MEDIA_SAMPLES, wav } from '../../test/mounted/media-samples';
import { mayBePlayable, mediaTypeOf } from '../lib/drive-media';

const typeOf = (bytes: Uint8Array | string) => mediaTypeOf(new Blob([typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : new Uint8Array(bytes)]));
const box = (type: string, body: string) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(8 + body.length);
  return size.toString('latin1') + type + body;
};

test('Play is offered by the ending of the name, never for a file kept for download only', () => {
  for (const name of ['a.mp4', 'a.MOV', 'a.webm', 'a.mp3', 'a.m4a', 'a.wav', 'a.b.ogg']) assert.equal(mayBePlayable({ name, download_only: false }), true, name);
  for (const name of ['a.mkv', 'a.avi', 'a.flac', 'a.html', 'mp4', '.mp4', 'a.mp4.txt', 'a.__proto__']) assert.equal(mayBePlayable({ name, download_only: false }), false, name);
  assert.equal(mayBePlayable({ name: 'a.mp4', download_only: true }), false);
});

test('the media type comes from the first bytes', async () => {
  assert.equal(await typeOf(MEDIA_SAMPLES.videoWebm), 'video/webm');
  assert.equal(await typeOf(MEDIA_SAMPLES.audioWebm), 'audio/webm');
  assert.equal(await typeOf(MEDIA_SAMPLES.videoMp4), 'video/mp4');
  assert.equal(await typeOf(MEDIA_SAMPLES.hevcMp4), 'video/mp4');
  assert.equal(await typeOf(MEDIA_SAMPLES.mov), 'video/quicktime');
  assert.equal(await typeOf(MEDIA_SAMPLES.m4a), 'audio/mp4');
  assert.equal(await typeOf(MEDIA_SAMPLES.mp3), 'audio/mpeg');
  assert.equal(await typeOf(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0])), 'audio/mpeg', 'an MP3 without tags');
  assert.equal(await typeOf(MEDIA_SAMPLES.ogg), 'audio/ogg');
  assert.equal(await typeOf(wav()), 'audio/wav');
});

test('an MP4 with sound only is sound, whatever stands before its index', async () => {
  const sound = box('ftyp', 'isom\0\0\0\0isom') + box('mdat', 'vide'.repeat(20)) + box('moov', box('trak', box('hdlr', '\0'.repeat(8) + 'soun' + '\0'.repeat(12))));
  assert.equal(await typeOf(sound), 'audio/mp4');
  assert.equal(await typeOf(sound.replace('soun', 'vide')), 'video/mp4');
});

test('anything else has no media type', async () => {
  for (const [what, bytes] of Object.entries({
    empty: '', short: 'ID', html: '<html><script>1</script></html>', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', pdf: '%PDF-1.4 ftypisom', text: 'plain words',
    jpeg: '\xff\xd8\xff\xe0\0\x10JFIF\0\x01', utf16: '\xff\xfea\0b\0', aac: '\xff\xf1\x50\x80\0\0\0\0', webp: 'RIFF\x10\0\0\0WEBPVP8 ', avi: 'RIFF\x10\0\0\0AVI LIST',
    heic: box('ftyp', 'heic\0\0\0\0mif1heic'), avif: box('ftyp', 'avif\0\0\0\0avifmif1miafMA1B'), 'moving avif': box('ftyp', 'avis\0\0\0\0avismsf1iso8'),
    'ogg video': 'OggS\0\x02' + '\0'.repeat(22) + '\x80theora', mkv: MEDIA_SAMPLES.mkv,
  })) assert.equal(await typeOf(bytes), null, what);
});

// A track's codec name as WebM writes it: its element (0x86), its length, the name.
const codec = (name: string) => `\x86${String.fromCharCode(0x80 + name.length)}${name}`;
const webm = (rest: string) => `\x1a\x45\xdf\xa3\x87\x42\x82\x84webm${rest}`;

test('a WebM is sound or a video by the names of its codecs', async () => {
  const sound = Buffer.from(MEDIA_SAMPLES.audioWebm).toString('latin1');
  assert.equal(await typeOf(sound + 'V_'), 'audio/webm', 'V_ in the sound');
  assert.equal(await typeOf(webm(`Our V_ notes${codec('A_VORBIS')}`)), 'audio/webm', 'V_ in the title');
  for (const name of ['A_OPUS', 'A_VORBIS']) assert.equal(await typeOf(webm('\0'.repeat(20_000) + codec(name) + 'V_')), 'audio/webm', `${name} after the first 4 KB`);
  for (const name of ['V_VP8', 'V_VP9', 'V_AV1']) {
    assert.equal(await typeOf(webm(codec(name) + codec('A_OPUS'))), 'video/webm', name);
    assert.equal(await typeOf(webm('\0'.repeat(20_000) + codec('A_OPUS') + codec(name))), 'video/webm', `${name} after the first 4 KB`);
    assert.equal(await typeOf(webm(codec('A_VORBIS') + '\0'.repeat(5000) + codec(name))), 'video/webm', `${name} after a long sound track`);
  }
  assert.equal(await typeOf(webm('no names')), 'video/webm', 'no name at all');
  const late = counted(webm('\0'.repeat(70_000) + codec('A_OPUS')));
  assert.equal(await mediaTypeOf(late.blob), 'video/webm', 'names after 64 KB are not looked for');
  assert.ok(late.asked() <= 64 * 1024 + 4096, `asked for ${late.asked()} bytes`);
});

/** A Blob that counts the bytes asked of it. */
function counted(text: string) {
  const blob = new Blob([Buffer.from(text, 'latin1')]);
  const slice = blob.slice.bind(blob);
  let asked = 0;
  blob.slice = (start = 0, end = blob.size, type) => {
    const part = slice(start, end, type);
    asked += part.size;
    return part;
  };
  return { blob, asked: () => asked };
}

test('the picture of an MP4 is looked for in pieces, in at most 8 MB', async () => {
  const LIMIT = 8 * 1024 * 1024;
  const ftyp = box('ftyp', 'isom\0\0\0\0isom');
  const handler = (kind: string) => box('hdlr', '\0'.repeat(8) + kind + '\0'.repeat(12));
  const toTheEnd = (body: string) => `${ftyp}\0\0\0\0moov${body}`;

  const endless = counted(toTheEnd('\0'.repeat(LIMIT + 100_000) + handler('soun')));
  assert.equal(await mediaTypeOf(endless.blob), 'video/mp4', 'not read to its end, so taken for a video');
  assert.ok(endless.asked() <= LIMIT, `asked for ${endless.asked()} bytes`);
  const early = counted(toTheEnd(handler('vide') + '\0'.repeat(LIMIT)));
  assert.equal(await mediaTypeOf(early.blob), 'video/mp4');
  assert.ok(early.asked() < 1024 * 1024, `asked for ${early.asked()} bytes`);
  const named = counted(ftyp + box('moov', '\0'.repeat(LIMIT + 100_000)));
  assert.equal(await mediaTypeOf(named.blob), 'video/mp4', 'the same with its size written out');
  assert.ok(named.asked() <= LIMIT, `asked for ${named.asked()} bytes`);
  assert.equal(await typeOf(toTheEnd('\0'.repeat(300_000) + handler('soun'))), 'audio/mp4', 'size 0, read to its end');

  const large = (size: number, rest: string) => { const wide = Buffer.alloc(8); wide.writeBigUInt64BE(BigInt(size)); return `${ftyp}\0\0\0\x01moov${wide.toString('latin1')}${rest}`; };
  for (const size of [0, 8, 15]) assert.equal(await typeOf(large(size, handler('soun'))), 'video/mp4', `a 64-bit size of ${size} can't be right`);
  assert.equal(await typeOf(large(16 + handler('soun').length, handler('soun'))), 'audio/mp4');

  // The handler at every place around each border between two pieces of 64 KB.
  const start = toTheEnd('').length - 8;
  for (const border of [start + 65_536, start + 2 * 65_536]) for (let before = 0; before <= 40; before += 1) {
    const pad = border - before - start - 8;
    assert.equal(await typeOf(toTheEnd('\0'.repeat(pad) + handler('vide') + '\0'.repeat(200))), 'video/mp4', `${before} bytes before ${border}`);
  }
});

test('an ID3 start needs a valid header', async () => {
  assert.equal(await typeOf('ID3\x04\0\0\0\0\x02\x01'), 'audio/mpeg');
  for (const [what, bytes] of Object.entries({
    short: 'ID3\x04\0\0\0\0\x02', version: 'ID3\xff\0\0\0\0\x02\x01', revision: 'ID3\x04\xff\0\0\0\x02\x01',
    'first size byte': 'ID3\x04\0\0\x80\0\x02\x01', 'last size byte': 'ID3\x04\0\0\0\0\x02\x80',
  })) assert.equal(await typeOf(bytes), null, what);
});

test('an Ogg file has version 0, and is a video only with a Theora header', async () => {
  const page = `OggS\0\x02${'\0'.repeat(22)}`;
  assert.equal(await typeOf(`${page}OpusHead OpusTags TITLE=About theora`), 'audio/ogg');
  assert.equal(await typeOf(`${page}\x80theora`), null);
  for (const bytes of ['OggS', 'OggS\x01\x02', 'OggS are containers']) assert.equal(await typeOf(bytes), null, bytes);
});

test('a picture’s own brand is never a video, whatever the other brands say', async () => {
  for (const brand of ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis']) assert.equal(await typeOf(box('ftyp', `${brand}\0\0\0\0isommp41mp42`)), null, brand);
  assert.equal(await typeOf(box('ftyp', 'XAVC\0\0\0\0isom')), 'video/mp4', 'a camera’s own brand');
});
