import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createNativeCreateIntent } from './native-create-intent';

/** What a browser gives a page at http://192.168.1.10:3000. */
function onPlainHttp(t: { after(fn: () => void): void }) {
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: (into: Uint8Array) => real.getRandomValues(into) } });
  t.after(() => Object.defineProperty(globalThis, 'crypto', { configurable: true, value: real }));
}

test('over plain HTTP a message gets its key, and the same message the same one', async (t) => {
  onPlainHttp(t);
  (await import('./plain-http')).addWhatPlainHttpLacks();
  const intent = createNativeCreateIntent('plain-http');
  const key = await intent.keyFor({ content: 'Hello' });
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(await intent.keyFor({ content: 'Hello' }), key);
  assert.notEqual(await intent.keyFor({ content: 'Hello again' }), key);
});

test('its SHA-256 is the browser’s', async () => {
  const { sha256 } = await import('./plain-http');
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 131 + 7) % 256);
  for (const length of [0, 1, 3, 54, 55, 56, 63, 64, 65, 119, 120, 128, 1000]) {
    const part = bytes.slice(0, length);
    assert.equal(Buffer.from(sha256(part)).toString('hex'), createHash('sha256').update(part).digest('hex'), `${length} bytes`);
  }
});

test('what the browser has is left alone, and the app loads this first', async () => {
  const { subtle } = crypto;
  const { randomUUID } = crypto;
  (await import('./plain-http')).addWhatPlainHttpLacks();
  assert.equal(crypto.subtle, subtle);
  assert.equal(crypto.randomUUID, randomUUID);
  const providers = readFileSync(new URL('../app/providers.tsx', import.meta.url), 'utf8');
  assert.match(providers, /^'use client';\s+import '@\/lib\/plain-http';/);
});
