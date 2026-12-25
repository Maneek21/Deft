// The multipart/form-data body of POST /api/upload (routes/upload.ts), read
// as a stream: a part's bytes are handed on as they arrive, so a file is
// never held whole in memory.
//
// Only the lines between the parts are found here. What a part's headers say
// (its name, file name, type and base64 transfer encoding) is read by the
// platform's own form parser, from a small form holding those headers and
// four bytes, so names and types come out as Request.formData() gives them.
// Like there, a form that ends early, has no boundary or holds anything after
// its last line can't be read.
import { MIMEType } from 'node:util';
import { bufferToFormData } from 'hono/utils/buffer';
import { MAX_UPLOAD_MS, readWithin } from './drive-file-store.js';

/** All the part headers of one form together. */
const MAX_HEADER_BYTES = 64 * 1024;
const CRLF = Buffer.from('\r\n');
const HEADERS_END = Buffer.from('\r\n\r\n');

/** The body is larger than allowed. */
export class UploadFormTooLargeError extends Error {}
/** The body is not a form that can be read. */
export class UploadFormUnreadableError extends Error {}

/** What a form entry sent as a file says it is. */
export type FormFile = { name: string; type: string };

/**
 * Reads the whole body, at most `maxBytes` of it, and calls `onEntry` for
 * each entry named `field`, in order: with the file it is and its bytes, or
 * with null for a plain value. Bytes `onEntry` leaves unread are passed
 * over, as are all other entries. A body that is not a form has no entries.
 * A size over the limit is told before anything else wrong with the body.
 */
export async function readUploadForm(body: ReadableStream<Uint8Array> | null, contentType: string, options: {
  field: string;
  maxBytes: number;
  signal?: AbortSignal;
  onEntry: (file: FormFile | null, bytes: AsyncIterableIterator<Buffer>) => Promise<void>;
}): Promise<void> {
  const reader = (body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })).getReader();
  const deadline = Date.now() + MAX_UPLOAD_MS;
  let total = 0;
  let headerBytes = 0;
  /** Bytes read and not used yet. */
  let held: Buffer = Buffer.alloc(0);

  const next = async (): Promise<Buffer | null> => {
    const { done, value } = await readWithin(reader, deadline, options.signal);
    if (done) return null;
    total += value.byteLength;
    if (total > options.maxBytes) throw new UploadFormTooLargeError();
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  };
  const more = async (): Promise<void> => {
    const chunk = await next();
    if (!chunk) throw new UploadFormUnreadableError();
    held = held.length > 0 ? Buffer.concat([held, chunk]) : chunk;
  };
  const startsWith = async (bytes: Buffer): Promise<boolean> => {
    while (held.length < bytes.length) await more();
    return held.subarray(0, bytes.length).equals(bytes);
  };

  /** The bytes up to `delimiter`, which is passed over. */
  async function* until(delimiter: Buffer): AsyncGenerator<Buffer> {
    for (;;) {
      const at = held.indexOf(delimiter);
      if (at >= 0) {
        const last = held.subarray(0, at);
        held = held.subarray(at + delimiter.length);
        if (last.length > 0) yield last;
        return;
      }
      // The delimiter may have begun at the end of what is held.
      const sure = held.length - (delimiter.length - 1);
      if (sure > 0) {
        const chunk = held.subarray(0, sure);
        held = held.subarray(sure);
        yield chunk;
      }
      await more();
    }
  }

  const headers = async (): Promise<Buffer> => {
    let at = held.indexOf(HEADERS_END);
    while (at < 0) {
      if (headerBytes + held.length > MAX_HEADER_BYTES) throw new UploadFormUnreadableError();
      await more();
      at = held.indexOf(HEADERS_END);
    }
    headerBytes += at;
    if (headerBytes > MAX_HEADER_BYTES) throw new UploadFormUnreadableError();
    const found = held.subarray(0, at);
    held = held.subarray(at + HEADERS_END.length);
    return found;
  };

  const parts = async (): Promise<void> => {
    const boundary = boundaryOf(contentType);
    if (boundary === null) throw new UploadFormUnreadableError();
    while (await startsWith(CRLF)) held = held.subarray(CRLF.length);
    const line = Buffer.from(`--${boundary}`);
    if (!await startsWith(line)) throw new UploadFormUnreadableError();
    held = held.subarray(line.length);
    const delimiter = Buffer.concat([CRLF, line]);
    while (await startsWith(CRLF)) {
      held = held.subarray(CRLF.length);
      if (await startsWith(CRLF)) throw new UploadFormUnreadableError();
      const entry = await readHeaders(await headers(), contentType, boundary);
      const bytes = until(delimiter);
      if (entry.name === options.field) await options.onEntry(entry.file, entry.base64 ? decodeBase64(bytes) : bytes);
      for await (const _ of bytes) { /* not wanted */ }
    }
    if (!await startsWith(Buffer.from('--'))) throw new UploadFormUnreadableError();
    // Nothing but line ends may follow.
    let after = 0;
    for (let chunk: Buffer | null = held.subarray(2); chunk; chunk = await next()) {
      for (const byte of chunk) if (byte !== CRLF[after++ % 2]) throw new UploadFormUnreadableError();
    }
    if (after % 2 !== 0) throw new UploadFormUnreadableError();
  };

  const media = contentType.split(';')[0]!.trim().toLowerCase();
  try {
    if (media === 'multipart/form-data') await parts();
    else while (await next()) { /* no entries, but its size still counts */ }
  } catch (error) {
    if (!(error instanceof UploadFormUnreadableError)) throw error;
    while (await next()) { /* only its size still counts */ }
    throw error;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** The form file's bytes as a web stream for writeDriveFileStream; each piece is asked for once the last one is written. */
export function streamOf(bytes: AsyncIterableIterator<Buffer>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await bytes.next();
      if (done) controller.close(); else controller.enqueue(value);
    },
  }, { highWaterMark: 0 });
}


function boundaryOf(contentType: string): string | null {
  try {
    return new MIMEType(contentType).params.get('boundary') || null;
  } catch {
    return null;
  }
}

async function readHeaders(headers: Buffer, contentType: string, boundary: string): Promise<{ name: string; file: FormFile | null; base64: boolean }> {
  const form = Buffer.concat([Buffer.from(`--${boundary}\r\n`), headers, Buffer.from(`\r\n\r\nAAAA\r\n--${boundary}--\r\n`)]);
  let entries: Array<[string, FormDataEntryValue]>;
  try {
    entries = [...await bufferToFormData(new Uint8Array(form).buffer, contentType)];
  } catch {
    throw new UploadFormUnreadableError();
  }
  const [name, value] = entries.length === 1 ? entries[0]! : [];
  if (name === undefined || value === undefined) throw new UploadFormUnreadableError();
  const file = typeof value === 'string' ? null : { name: value.name, type: value.type };
  // Four base64 characters are three bytes once decoded.
  return { name, file, base64: (typeof value === 'string' ? value.length : value.size) === 3 };
}

async function* decodeBase64(bytes: AsyncIterableIterator<Buffer>): AsyncGenerator<Buffer> {
  let held = '';
  for await (const chunk of bytes) {
    held += chunk.toString('latin1').replace(/[^A-Za-z0-9+/_-]/g, '');
    const whole = held.length - held.length % 4;
    if (whole > 0) yield Buffer.from(held.slice(0, whole), 'base64');
    held = held.slice(whole);
  }
  if (held) yield Buffer.from(held, 'base64');
}
