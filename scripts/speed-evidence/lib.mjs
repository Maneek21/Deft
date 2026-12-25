// Shared pieces of the before and after pack: settings, a small API client, waiting, and a PNG writer.
import { deflateSync } from 'node:zlib';

export const WEB = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:4010';
export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The value after `--name` on the command line, or the fallback. */
export function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  const value = at >= 0 ? process.argv[at + 1] : undefined;
  if (value === undefined && fallback === undefined) throw new Error(`--${name} is required`);
  return value ?? fallback;
}

export async function until(read, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await read(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${message} (waited ${Math.round(timeout / 1000)} s; last: ${String(last?.message ?? last).slice(0, 200)})`);
    await sleep(100);
  }
}

/** One made-up person talking to the API. */
export class Session {
  constructor(person, tokens = {}) {
    this.person = person;
    this.access = tokens.access ?? null;
    this.refresh = tokens.refresh ?? null;
  }

  async call(method, path, body, headers = {}) {
    const raw = body instanceof FormData || body instanceof Uint8Array;
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(this.access ? { authorization: `Bearer ${this.access}` } : {}),
        ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status} ${json?.code ?? ''} ${json?.error ?? ''}`);
    return json;
  }

  get(path) { return this.call('GET', path); }
  post(path, body = {}) { return this.call('POST', path, body); }
  patch(path, body = {}) { return this.call('PATCH', path, body); }

  take(json) {
    if (!json?.accessToken) throw new Error(`no session for ${this.person.name}`);
    this.access = json.accessToken;
    this.refresh = json.refreshToken;
    this.person.id = json.user?.id ?? this.person.id;
    return this;
  }

  async login() { return this.take(await this.post('/api/auth/login', { email: this.person.email, password: this.person.password })); }
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC[(crc ^ byte) & 255] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** A drawn picture (a sky, a sun and hills in the given hue), so no photo of a real place or person is used. */
export function picture(hue, width = 960, height = 600) {
  const rgb = (h, s, l) => [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  });
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const hill = height * (0.68 + 0.09 * Math.sin(x / 130 + hue) + 0.03 * Math.sin(x / 47));
      const near = height * (0.84 + 0.05 * Math.sin(x / 90 + 2));
      const sun = Math.hypot(x - width * 0.72, y - height * 0.3) < height * 0.11;
      const colour = y > near ? rgb(hue + 150, 0.35, 0.28)
        : y > hill ? rgb(hue + 130, 0.35, 0.42)
          : sun ? [255, 236, 179] : rgb(hue, 0.55, 0.55 + 0.35 * (y / height));
      rows.set(colour, y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
