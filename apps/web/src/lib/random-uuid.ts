type RandomSource = Pick<Crypto, 'getRandomValues'> & { randomUUID?: Crypto['randomUUID'] };

/** A random version 4 UUID (RFC 9562) made from `getRandomValues`, which a browser has on every address. */
export function randomUuidFrom(source: Pick<Crypto, 'getRandomValues'>): ReturnType<Crypto['randomUUID']> {
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Gives `crypto.randomUUID` to a page whose browser has none (a plain http address). The browser's own stays as it is. */
export function provideRandomUuid(source: RandomSource | undefined = globalThis.crypto): void {
  if (!source || typeof source.randomUUID === 'function') return;
  Object.defineProperty(source, 'randomUUID', { configurable: true, writable: true, value: () => randomUuidFrom(source) });
}
