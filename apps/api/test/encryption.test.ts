import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';

import { env } from '../src/lib/env.js';
import { decrypt, encrypt } from '../src/lib/encryption.js';

const HEX_PAYLOAD = /^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]*$/;

function referenceEncrypt(secret: string, plaintext: string, iv: Buffer): string {
  const key = scryptSync(secret, 'deft-salt', 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function splitPayload(payload: string): [string, string, string] {
  const parts = payload.split(':');
  assert.equal(parts.length, 3);
  return parts as [string, string, string];
}

function flipHexChar(hex: string, index: number): string {
  const flipped = (parseInt(hex[index]!, 16) ^ 0x1).toString(16);
  return hex.slice(0, index) + flipped + hex.slice(index + 1);
}

function assertInvalid(payload: unknown): void {
  assert.throws(() => decrypt(payload as string), /Invalid encrypted payload/);
}

test('encrypt and decrypt round-trip ASCII, multi-byte UTF-8, empty, and multi-KB text', () => {
  const samples = [
    'hello world',
    'ghp_exampleToken1234567890',
    'naïve café — 日本語テキスト 🚀🔐',
    '',
    'x'.repeat(8 * 1024) + '✓'.repeat(1024),
  ];
  for (const sample of samples) {
    const payload = encrypt(sample);
    assert.match(payload, HEX_PAYLOAD);
    assert.equal(decrypt(payload), sample);
  }
});

test('empty plaintext produces an empty ciphertext segment that decrypts', () => {
  const payload = encrypt('');
  const [, , encryptedHex] = splitPayload(payload);
  assert.equal(encryptedHex, '');
  assert.equal(decrypt(payload), '');
});

test('each encrypt call uses a fresh random IV', () => {
  const first = encrypt('same plaintext');
  const second = encrypt('same plaintext');
  assert.notEqual(first, second);
  assert.notEqual(splitPayload(first)[0], splitPayload(second)[0]);
  assert.equal(decrypt(first), 'same plaintext');
  assert.equal(decrypt(second), 'same plaintext');
});

test('decrypts payloads produced by the original scrypt + aes-256-gcm format', () => {
  const iv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const plaintext = 'stored credential — ✓';
  const payload = referenceEncrypt(env.ENCRYPTION_KEY, plaintext, iv);
  assert.equal(decrypt(payload), plaintext);

  const uppercase = payload.toUpperCase();
  assert.equal(decrypt(uppercase), plaintext);

  const emptyPayload = referenceEncrypt(env.ENCRYPTION_KEY, '', randomBytes(16));
  assert.equal(decrypt(emptyPayload), '');
});

test('derived key follows changes to env.ENCRYPTION_KEY', () => {
  const original = env.ENCRYPTION_KEY;
  const payloadA = encrypt('secret under key A');
  try {
    env.ENCRYPTION_KEY = 'alternate-test-encryption-key-0123456789';
    assert.throws(() => decrypt(payloadA));
    const payloadB = encrypt('secret under key B');
    assert.equal(decrypt(payloadB), 'secret under key B');
    const referenceB = referenceEncrypt(env.ENCRYPTION_KEY, 'reference B', randomBytes(16));
    assert.equal(decrypt(referenceB), 'reference B');
  } finally {
    env.ENCRYPTION_KEY = original;
  }
  assert.equal(decrypt(payloadA), 'secret under key A');
});

test('rejects non-string inputs', () => {
  for (const value of [null, undefined, 42, {}, ['a', 'b', 'c'], Buffer.from('abc')]) {
    assertInvalid(value);
  }
});

test('rejects payloads with the wrong number of segments', () => {
  const [iv, tag, cipher] = splitPayload(encrypt('segment check'));
  assertInvalid('');
  assertInvalid(iv);
  assertInvalid(`${iv}:${tag}`);
  assertInvalid(`${iv}:${tag}:${cipher}:`);
  assertInvalid(`${iv}:${tag}:${cipher}:00`);
});

test('rejects malformed IV segments', () => {
  const [iv, tag, cipher] = splitPayload(encrypt('iv check'));
  assertInvalid(`${iv.slice(0, 30)}:${tag}:${cipher}`);
  assertInvalid(`${iv}00:${tag}:${cipher}`);
  assertInvalid(`${'00'.repeat(16) + 'zz'}:${tag}:${cipher}`);
  assertInvalid(`${'zz' + iv.slice(2)}:${tag}:${cipher}`);
  assertInvalid(`:${tag}:${cipher}`);
});

test('rejects malformed or altered auth tag segments', () => {
  const payload = encrypt('tag check');
  const [iv, tag, cipher] = splitPayload(payload);
  assertInvalid(`${iv}:${tag.slice(0, 8)}:${cipher}`);
  assertInvalid(`${iv}:${tag.slice(0, 24)}:${cipher}`);
  assertInvalid(`${iv}:${tag}00:${cipher}`);
  assertInvalid(`${iv}:${'g' + tag.slice(1)}:${cipher}`);
  assertInvalid(`${iv}::${cipher}`);
  assert.throws(() => decrypt(`${iv}:${flipHexChar(tag, 0)}:${cipher}`));
  assert.throws(() => decrypt(`${iv}:${flipHexChar(tag, 31)}:${cipher}`));
});

test('rejects malformed or altered ciphertext segments', () => {
  const [iv, tag, cipher] = splitPayload(encrypt('ciphertext check'));
  assert.ok(cipher.length >= 4);
  assertInvalid(`${iv}:${tag}:${cipher}0`);
  assertInvalid(`${iv}:${tag}:${cipher.slice(0, -1)}`);
  assertInvalid(`${iv}:${tag}:${cipher.slice(0, -2)}zz`);
  assertInvalid(`${iv}:${tag}:zz${cipher}`);
  assert.throws(() => decrypt(`${iv}:${tag}:${flipHexChar(cipher, 0)}`));
  assert.throws(() => decrypt(`${iv}:${tag}:${cipher.slice(0, -2)}`));
  assert.throws(() => decrypt(`${iv}:${tag}:${cipher}00`));
  assert.throws(() => decrypt(`${flipHexChar(iv, 5)}:${tag}:${cipher}`));
});
