/** Finite transport limit; individual tools retain their narrower contracts. */
export const MCP_REQUEST_BYTES = 32 * 1024 * 1024;
/** The part of a request that is taken before the caller is known. */
export const MCP_OPEN_REQUEST_BYTES = 64 * 1024;

export interface McpRequestAdmission {
  /** Up to this many bytes nobody is asked. */
  openBytes: number;
  /** Asked once, before anything larger is kept. Throws to refuse (McpRequestRefusedError). */
  admitLarger: () => Promise<void>;
}

/** `reason` is what `admitLarger` threw. */
export class McpRequestRefusedError extends Error {
  constructor(readonly reason: unknown) {
    super('MCP request refused');
    this.name = 'McpRequestRefusedError';
  }
}

export class McpRequestBodyError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
    this.name = 'McpRequestBodyError';
  }
}

/**
 * Count actual streamed bytes, including absent or dishonest Content-Length.
 * A refused request is still taken to its end, without keeping it, so that the
 * caller can read the answer on the same connection. The answer stays the
 * refusal, however the rest of the request ends.
 */
export async function readMcpRequestJson(
  request: Request,
  maxBytes = MCP_REQUEST_BYTES,
  admission?: McpRequestAdmission,
): Promise<unknown> {
  const declared = request.headers.get('content-length');
  const declaredBytes = declared && /^\d+$/.test(declared) ? Number(declared) : 0;
  if (declaredBytes > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    throw new McpRequestBodyError(413, 'MCP request exceeds the transport limit');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new McpRequestBodyError(400, 'Invalid MCP JSON request');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let asked = false;
  const refusals: McpRequestRefusedError[] = [];
  const askAbove = async (size: number) => {
    if (!admission || asked || size <= admission.openBytes) return;
    asked = true;
    try {
      await admission.admitLarger();
    } catch (error) {
      refusals.push(new McpRequestRefusedError(error));
      chunks.length = 0;
    }
  };
  const abort = () => { void reader.cancel().catch(() => undefined); };
  request.signal.addEventListener('abort', abort, { once: true });
  try {
    request.signal.throwIfAborted();
    await askAbove(declaredBytes);
    while (true) {
      request.signal.throwIfAborted();
      const next = await reader.read();
      request.signal.throwIfAborted();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new McpRequestBodyError(413, 'MCP request exceeds the transport limit');
      }
      await askAbove(bytes);
      if (refusals.length === 0) chunks.push(next.value);
    }
    if (refusals[0]) throw refusals[0];
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
    } catch {
      throw new McpRequestBodyError(400, 'Invalid MCP JSON request');
    }
  } catch (error) {
    throw refusals[0] ?? error;
  } finally {
    request.signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}
