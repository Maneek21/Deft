// A drive file download's slot (lib/drive-file-store.ts, deliverWithRelease)
// is freed exactly once however the download ends: every byte read, the
// client cancelling or going away, the reader stalling, or the deadline.
// One person has at most half of the places (takeDriveDownloadSlot).
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { serve } from '@hono/node-server';
import { deliverWithRelease, takeDriveDownloadSlot } from '../src/lib/drive-file-store.js';

function source(chunks: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) { controller.close(); return; }
      sent += 1;
      controller.enqueue(new Uint8Array([sent]));
    },
  });
}

function counter() {
  let releases = 0;
  return { release: () => { releases += 1; }, get count() { return releases; } };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('reading every byte releases once, and the bytes arrive in order', async () => {
  const slot = counter();
  const body = deliverWithRelease(source(3), slot.release);
  const got = Buffer.from(await new Response(body).arrayBuffer());
  assert.deepEqual([...got], [1, 2, 3]);
  assert.equal(slot.count, 1);
});

test('the client cancelling releases once', async () => {
  const slot = counter();
  const reader = deliverWithRelease(source(10), slot.release).getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(slot.count, 1);
});

test('a reader that stops reading is ended and released after the stall time', async () => {
  const slot = counter();
  const reader = deliverWithRelease(source(10), slot.release, { stallMs: 30 }).getReader();
  await reader.read();
  await wait(80);
  assert.equal(slot.count, 1);
  await assert.rejects(reader.read());
});

test('the deadline ends a download that is still being read', async () => {
  const slot = counter();
  const reader = deliverWithRelease(source(1_000_000), slot.release, { stallMs: 10_000, maxMs: 40 }).getReader();
  const started = Date.now();
  await assert.rejects(async () => { for (;;) { const { done } = await reader.read(); if (done) break; await wait(5); } });
  assert.ok(Date.now() - started < 5_000);
  assert.equal(slot.count, 1);
});

test('the request going away releases once, even before anything is read', async () => {
  const slot = counter();
  const abort = new AbortController();
  const reader = deliverWithRelease(source(10), slot.release, { signal: abort.signal }).getReader();
  abort.abort();
  assert.equal(slot.count, 1);
  await assert.rejects(reader.read());
  await reader.cancel().catch(() => undefined);
  assert.equal(slot.count, 1);
});

test('a source that fails releases once', async () => {
  const slot = counter();
  const failing = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('disk')); } });
  await assert.rejects(new Response(deliverWithRelease(failing, slot.release)).arrayBuffer());
  assert.equal(slot.count, 1);
});

/** Takes places for `person` until one is refused, gives them all back, and answers how many there were. */
function placesFor(person: string): number {
  const taken: Array<() => void> = [];
  for (let slot = takeDriveDownloadSlot(person); slot && taken.length < 100; slot = takeDriveDownloadSlot(person)) taken.push(slot);
  for (const release of taken) release();
  return taken.length;
}

/** Runs `body` with a way to take places, and gives back all it took, also when it fails. */
async function withPlaces(body: (take: typeof takeDriveDownloadSlot) => unknown): Promise<void> {
  const taken: Array<() => void> = [];
  try {
    await body((person) => {
      const release = takeDriveDownloadSlot(person);
      if (release) taken.push(release);
      return release;
    });
  } finally {
    for (const release of taken) release();
  }
}

test('one person has half of the places, and all people together have all of them', async () => {
  await withPlaces((take) => {
    const ana = Array.from({ length: 8 }, () => take('ana'));
    assert.ok(ana.every(Boolean));
    assert.equal(take('ana'), null);
    const ben = Array.from({ length: 8 }, () => take('ben'));
    assert.ok(ben.every(Boolean), 'the other half is there for somebody else');
    assert.equal(take('cleo'), null, 'no more places in all');
    // Given back twice: one place, not two.
    ana[0]!();
    ana[0]!();
    assert.ok(take('ana'));
    assert.equal(take('ana'), null);
    assert.equal(take('cleo'), null);
  });
  for (const person of ['ana', 'ben', 'cleo']) assert.equal(placesFor(person), 8);
});

test('a person has the place back however the download ends', async () => {
  const abort = new AbortController();
  const failing = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('disk')); } });
  const ends: Record<string, (release: () => void) => Promise<unknown>> = {
    'read to the end': (release) => new Response(deliverWithRelease(source(3), release)).arrayBuffer(),
    cancelled: (release) => deliverWithRelease(source(3), release).cancel(),
    stalled: async (release) => { deliverWithRelease(source(3), release, { stallMs: 20 }); await wait(60); },
    'past its deadline': async (release) => { deliverWithRelease(source(3), release, { maxMs: 20 }); await wait(60); },
    'the request went away': async (release) => { deliverWithRelease(source(3), release, { signal: abort.signal }); abort.abort(); },
    failed: (release) => assert.rejects(new Response(deliverWithRelease(failing, release)).arrayBuffer()),
  };
  for (const [name, end] of Object.entries(ends)) {
    await withPlaces(async (take) => {
      for (let other = 0; other < 7; other += 1) assert.ok(take('ana'), name);
      const release = take('ana');
      assert.ok(release, name);
      assert.equal(take('ana'), null, name);
      await end(release);
      // The download itself gave its place back, and only that one.
      const next = take('ana');
      assert.ok(next, name);
      assert.equal(take('ana'), null, name);
      release();
      assert.equal(take('ana'), null, name);
      next();
    });
    assert.equal(placesFor('ana'), 8, name);
  }
});

test('a download that is broken off, or that nobody reads, is one line in the log', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => { logged.push(parts.map((part) => (typeof part === 'string' ? part : inspect(part))).join(' ')); });
  const endless = () => new ReadableStream<Uint8Array>({ async pull(controller) { await wait(1); controller.enqueue(new Uint8Array(64 * 1024)); } }, { highWaterMark: 0 });
  for (const breaksOff of [true, false]) {
    logged.length = 0;
    const slot = counter();
    const server = serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(deliverWithRelease(endless(), slot.release, { signal: req.signal, stallMs: breaksOff ? 10_000 : 150 })) });
    try {
      await new Promise((resolve) => { if (server.listening) resolve(null); else server.once('listening', resolve); });
      const client = request({ port: (server.address() as AddressInfo).port, host: '127.0.0.1' });
      client.on('error', () => undefined);
      client.end();
      const answer = await new Promise<import('node:http').IncomingMessage>((resolve) => { client.once('response', resolve); });
      answer.on('error', () => undefined);
      if (breaksOff) { await new Promise((resolve) => { answer.once('data', resolve); }); client.destroy(); }
      for (let waited = 0; slot.count === 0 && waited < 5_000; waited += 20) await wait(20);
      await wait(50);
      assert.equal(slot.count, 1);
      for (const line of logged) assert.doesNotMatch(line, /\n/, 'no stack');
      client.destroy();
    } finally {
      server.close();
    }
  }
});
