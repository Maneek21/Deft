import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit as honoBodyLimit } from 'hono/body-limit';

/** The most that is read of one request with a body that is too large, and the most such requests read at a time. */
const DISCARD_BYTES = 2 * 1024 * 1024;
const MOST_DISCARDING = 16;
let discarding = 0;

/** Give a caller still writing a short chance to finish before sending the 413. */
async function discardRemainder(c: Context, reader: ReadableStreamDefaultReader<Uint8Array>, remaining: number) {
  const stop = () => {
    c.header('Connection', 'close');
    void reader.cancel().catch(() => undefined);
  };
  const timeout = 1500;
  const deadline = performance.now() + timeout;
  const timer = setTimeout(stop, timeout);
  discarding += 1;
  try {
    while (remaining > 0 && performance.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) return;
      remaining -= value.byteLength;
    }
    stop();
  } catch {
    stop();
  } finally {
    discarding -= 1;
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export function bodyLimit(options: { maxSize: number; onError: (c: Context) => Response }): MiddlewareHandler {
  const limit = honoBodyLimit(options);
  return async (c, next) => {
    const raw = c.req.raw;
    if (!c.env?.incoming || !raw.body) return limit(c, next);
    // Hono keeps the reader locked when a chunk crosses the limit. Give it a
    // separate stream so the rest can be discarded one piece at a time.
    const reader = raw.headers.has('transfer-encoding') || !raw.headers.has('content-length') ? raw.body.getReader() : undefined;
    if (reader) {
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            reader.releaseLock();
            controller.close();
          }
          else controller.enqueue(value);
        },
      }, { highWaterMark: 0 });
      c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, signal: raw.signal, body, duplex: 'half' } as RequestInit);
    }
    return honoBodyLimit({
      ...options,
      onError: async (ctx) => {
        // A chunked body was read up to the limit already.
        const remaining = DISCARD_BYTES - (reader ? options.maxSize : 0);
        const declared = reader ? 0 : Number(raw.headers.get('content-length'));
        if (declared > remaining || discarding >= MOST_DISCARDING) ctx.header('Connection', 'close');
        else await discardRemainder(ctx, reader ?? raw.body!.getReader(), remaining);
        return options.onError(ctx);
      },
    })(c, next);
  };
}

/**
 * The request's JSON body, or undefined when it is missing or malformed, so
 * the route's schema refuses it with 400 VALIDATION_ERROR. A body that
 * defaulted to `{}` instead would pass a schema whose fields are all optional
 * (a PATCH) and answer 200 to malformed JSON.
 */
export function jsonBody(c: Context): Promise<unknown> {
  return c.req.json().catch(() => undefined);
}

/** JSON's own whitespace bytes: space, tab, line feed and carriage return. */
const JSON_WHITESPACE_BYTES = new Set([0x20, 0x09, 0x0a, 0x0d]);

/**
 * For a route that takes no body: true when the body has no bytes, or only
 * JSON whitespace bytes, or holds a JSON value (which the route ignores; a
 * byte order mark before it is tolerated); false for anything else, which
 * the route answers with 400 VALIDATION_ERROR before changing anything.
 *
 * Emptiness is decided on the raw bytes: decoding to text strips a byte
 * order mark, so a body of only a BOM (or a BOM and whitespace) would read
 * as empty. It is parsed once, from those same bytes. Hono keeps the bytes,
 * so a later read of the body still works.
 */
export async function noBodyOrJson(c: Context): Promise<boolean> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await c.req.arrayBuffer());
  } catch {
    return false;
  }
  if (bytes.every((byte) => JSON_WHITESPACE_BYTES.has(byte))) return true;
  try {
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return true;
  } catch {
    return false;
  }
}
