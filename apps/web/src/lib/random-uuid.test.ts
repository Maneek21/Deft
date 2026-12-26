import test from 'node:test';
import assert from 'node:assert/strict';
import { provideRandomUuid, randomUuidFrom } from './random-uuid';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const filledWith = (byte: number) => ({ getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
  (array as unknown as Uint8Array).fill(byte);
  return array;
} });

test('makes a version 4 id from the random bytes', () => {
  assert.equal(randomUuidFrom(filledWith(0x00)), '00000000-0000-4000-8000-000000000000');
  assert.equal(randomUuidFrom(filledWith(0xff)), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
  const ids = Array.from({ length: 5_000 }, () => randomUuidFrom(crypto));
  for (const id of ids) assert.match(id, V4);
  assert.equal(new Set(ids).size, ids.length);
});

test('gives randomUUID to a browser that has none, and nothing else', () => {
  const page: { getRandomValues: Crypto['getRandomValues']; randomUUID?: Crypto['randomUUID']; subtle?: SubtleCrypto } = {
    getRandomValues: crypto.getRandomValues.bind(crypto),
  };
  provideRandomUuid(page);
  assert.match(page.randomUUID!(), V4);
  assert.notEqual(page.randomUUID!(), page.randomUUID!());
  assert.equal('subtle' in page, false);
  assert.deepEqual(Object.keys(page), ['getRandomValues']);
});

test('leaves the browser\'s own randomUUID as it is', () => {
  const own = () => '11111111-1111-4111-8111-111111111111' as const;
  const page = { getRandomValues: crypto.getRandomValues.bind(crypto), randomUUID: own };
  provideRandomUuid(page);
  assert.equal(page.randomUUID, own);
});

test('the file Next runs first gives randomUUID to the page', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const page: { getRandomValues: Crypto['getRandomValues']; randomUUID?: Crypto['randomUUID'] } = { getRandomValues: crypto.getRandomValues.bind(crypto) };
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: page });
  try { await import('../instrumentation-client'); } finally { Object.defineProperty(globalThis, 'crypto', before); }
  assert.match(page.randomUUID!(), V4);
});
