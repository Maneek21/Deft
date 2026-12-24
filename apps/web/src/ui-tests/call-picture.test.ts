import assert from 'node:assert/strict';
import test from 'node:test';
import { outgoingMedia } from '../lib/huddle-picture';

// Firefox has requestFrame on the stream of a canvas, every other browser on its track.
for (const [where, on] of [['the track', 'track'], ['the stream, as in Firefox', 'stream']] as const) {
  test(`the last picture is cleared with requestFrame on ${where}`, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let sent = 0;
    const send = { requestFrame() { sent += 1; } };
    const track = { readyState: 'live', ...(on === 'track' ? send : {}) };
    const canvas = {
      getContext: () => ({ fillRect() {} }),
      captureStream: () => ({ getVideoTracks: () => [track], ...(on === 'stream' ? send : {}) }),
    };
    const before = { document: globalThis.document, MediaStream: globalThis.MediaStream };
    t.after(() => { Object.assign(globalThis, before); });
    Object.assign(globalThis, { document: { createElement: () => canvas }, MediaStream: class {} });

    const media = outgoingMedia({ getAudioTracks: () => [] } as unknown as MediaStream);
    media.clear();
    t.mock.timers.tick(1_000);
    assert.equal(sent, 3);

    track.readyState = 'ended';
    media.clear();
    t.mock.timers.tick(1_000);
    assert.equal(sent, 3);
  });
}
