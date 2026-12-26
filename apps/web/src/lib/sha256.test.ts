import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeCreateIntent } from './native-create-intent';
import { approvalContinuationIdempotencyKey } from './approval-continuation';
import { plainSha256Hex, sha256Hex } from './sha256';

const bytes = (text: string) => new TextEncoder().encode(text);

/** Runs with the `crypto` of a page on a plain http address: `getRandomValues` and `randomUUID`, no `subtle`. */
async function withoutSubtle<T>(run: () => Promise<T>): Promise<T> {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {
    getRandomValues: real.getRandomValues.bind(real), randomUUID: real.randomUUID.bind(real),
  } });
  try { return await run(); } finally { Object.defineProperty(globalThis, 'crypto', own); }
}

test('gives the published SHA-256 examples', () => {
  for (const [text, hash] of [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
  ] as const) assert.equal(plainSha256Hex(bytes(text)), hash);
});

test('gives the same text as crypto.subtle for every length around the block size', async () => {
  for (let length = 0; length <= 260; length += 1) {
    const input = crypto.getRandomValues(new Uint8Array(length));
    const own = Buffer.from(await crypto.subtle.digest('SHA-256', input)).toString('hex');
    assert.equal(plainSha256Hex(input), own, `length ${length}`);
  }
});

test('hashes a text the same with and without crypto.subtle', async () => {
  for (const text of ['', 'Hello', 'Grüße, 你好, 👋🏽', '\ud800 half a pair', 'x'.repeat(40_000)]) {
    assert.equal(await withoutSubtle(() => sha256Hex(text)), await sha256Hex(text));
  }
});

test('a request keeps its key without crypto.subtle, and another request gets another key', async () => {
  await withoutSubtle(async () => {
    const intent = createNativeCreateIntent('message:room');
    const key = await intent.keyFor({ content: 'Hello', file_ids: [] });
    assert.equal(await intent.keyFor({ file_ids: [], content: 'Hello' }), key);
    assert.notEqual(await intent.keyFor({ content: 'Hello!', file_ids: [] }), key);
  });
});

test('the key of a continuation is the same with and without crypto.subtle', async () => {
  const key = await approvalContinuationIdempotencyKey('room', 'confirmation');
  assert.match(key, /^approval-continue:[0-9a-f]{64}$/);
  assert.equal(await withoutSubtle(() => approvalContinuationIdempotencyKey('room', 'confirmation')), key);
});
