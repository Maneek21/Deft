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
