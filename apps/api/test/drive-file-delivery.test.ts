// A drive file download's slot (lib/drive-file-store.ts, deliverWithRelease)
// is freed exactly once however the download ends: every byte read, the
// client cancelling or going away, the reader stalling, or the deadline.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverWithRelease } from '../src/lib/drive-file-store.js';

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
