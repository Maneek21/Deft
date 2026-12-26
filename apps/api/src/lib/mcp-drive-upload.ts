// Two-step binary upload protocol for MCP Drive tools.
//
// Keeps raw binary payloads completely outside the LLM context window:
//   1. MCP tool `drive_upload_prepare` validates live Drive permissions and
//      returns a short-lived, single-use HMAC-signed upload ticket + PUT URL.
//   2. The caller (curl, host worker, or MCP client runtime) streams raw bytes
//      directly to `PUT /api/drive-files/mcp-upload/:uploadId`, staged via the
//      same `writeDriveFileStream` + `processAttachmentHead` +
//      `driveFileProcessing` path used by web Drive uploads.
//   3. MCP tool `drive_upload_finalize` verifies ticket ownership, re-checks
//      live Drive access (failing closed if revoked after prepare), and commits
//      the staged bytes via `createDriveFile` or `addDriveFileVersion`.

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { MAX_ATTACHMENT_BYTES, processAttachmentHead } from './attachment-processor.js';
import { discardDriveFile, writeDriveFileStream } from './drive-file-store.js';
import {
  addDriveFileVersion,
  cleanDriveFileName,
  createDriveFile,
  discardUnrecordedFile,
  driveFileProcessing,
  driveFileStorageKey,
  precheckNewVersion,
  precheckUpload,
  type DriveFileShape,
  type StoredUpload,
} from './drive-files.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import type { DriveActor } from './drive-locks.js';
import { publicApiBase } from './public-api-base.js';
import { env } from './env.js';

export const MCP_DRIVE_UPLOAD_TTL_MS = 10 * 60_000;
export const MCP_DRIVE_UPLOAD_MAX_TICKETS = 2000;

const TOKEN_PREFIX = 'du1.';
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;
const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type McpDriveUploadMode = 'create' | 'new_version';
export type McpDriveUploadErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422;

export class McpDriveUploadError extends Error {
  constructor(
    readonly status: McpDriveUploadErrorStatus,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'McpDriveUploadError';
  }
}

export type PrepareMcpDriveUploadParams = {
  actor: DriveActor;
  mode: McpDriveUploadMode;
  drive_id?: string | null;
  folder_id?: string | null;
  file_id?: string | null;
  name?: string | null;
  mime_type: string;
  size_bytes: number;
  expected_sha256?: string | null;
};

export type PreparedMcpDriveUpload = {
  upload_id: string;
  upload_token: string;
  upload_url: string;
  method: 'PUT';
  headers: {
    'X-Deft-Upload-Token': string;
    'Content-Type': string;
    'Content-Length': string;
  };
  expires_at: string;
  max_bytes: number;
  size_bytes: number;
  mode: McpDriveUploadMode;
  auth_note: string;
};

export type ReceiveMcpDriveUploadOptions = {
  declaredLength?: number | null;
  signal?: AbortSignal;
  authenticatedUser?: DriveActor | null;
};

export type ReceivedMcpDriveUpload = {
  upload_id: string;
  received: true;
  size_bytes: number;
  content_sha256: string;
  detected_mime_type: string;
  expires_at: string;
};

export type FinalizeMcpDriveUploadParams = {
  actor: DriveActor;
  upload_id: string;
};

export type FinalizedMcpDriveUpload = {
  finalized: true;
  idempotent_replay: boolean;
  mode: McpDriveUploadMode;
  upload_id: string;
  file: DriveFileShape;
};

export type McpDriveUploadDeps = {
  driveFilesEnabled: () => boolean;
  precheckUpload: typeof precheckUpload;
  precheckNewVersion: typeof precheckNewVersion;
  createDriveFile: typeof createDriveFile;
  addDriveFileVersion: typeof addDriveFileVersion;
  cleanDriveFileName: typeof cleanDriveFileName;
  driveFileStorageKey: typeof driveFileStorageKey;
  driveFileProcessing: typeof driveFileProcessing;
  processAttachmentHead: typeof processAttachmentHead;
  writeDriveFileStream: typeof writeDriveFileStream;
  /** With `orgId`, only bytes that no record of that workspace names, or may after `failure`. */
  discardDriveFile: (key: string, orgId?: string, failure?: unknown) => Promise<void>;
  now: () => number;
  signingSecret: () => string;
  apiBaseUrl: () => string;
  ttlMs: number;
  maxTickets: number;
};

type TicketState = 'pending' | 'receiving' | 'uploaded' | 'finalizing' | 'finalized' | 'failed';

type UploadTicket = {
  uploadId: string;
  orgId: string;
  userId: string;
  mode: McpDriveUploadMode;
  driveId: string | null;
  folderId: string | null;
  fileId: string | null;
  name: string | null;
  mimeType: string;
  sizeBytes: number;
  expectedSha256: string | null;
  createdAt: number;
  expiresAt: number;
  state: TicketState;
  stagedUpload: StoredUpload | null;
  receivedSha256: string | null;
  finalizedFile: DriveFileShape | null;
};

function defaultDeps(): McpDriveUploadDeps {
  return {
    driveFilesEnabled,
    precheckUpload,
    precheckNewVersion,
    createDriveFile,
    addDriveFileVersion,
    cleanDriveFileName,
    driveFileStorageKey,
    driveFileProcessing,
    processAttachmentHead,
    writeDriveFileStream,
    discardDriveFile: (key, orgId, failure) => (orgId === undefined ? discardDriveFile(key) : discardUnrecordedFile(orgId, key, failure)),
    now: () => Date.now(),
    signingSecret: () => env.ENCRYPTION_KEY,
    apiBaseUrl: publicApiBase,
    ttlMs: MCP_DRIVE_UPLOAD_TTL_MS,
    maxTickets: MCP_DRIVE_UPLOAD_MAX_TICKETS,
  };
}

function normalizeMimeType(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new McpDriveUploadError(400, 'INVALID_MIME_TYPE', 'mime_type is required');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new McpDriveUploadError(400, 'INVALID_MIME_TYPE', 'mime_type must be a non-empty MIME type up to 200 characters');
  }
  const essence = trimmed.split(';', 1)[0]!.trim().toLowerCase();
  if (!MIME_TYPE_RE.test(essence)) {
    throw new McpDriveUploadError(400, 'INVALID_MIME_TYPE', 'mime_type must be a valid MIME type such as application/pdf or image/png');
  }
  return essence;
}

function normalizeSizeBytes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    throw new McpDriveUploadError(400, 'INVALID_SIZE', 'size_bytes must be a safe integer');
  }
  if (raw <= 0) {
    throw new McpDriveUploadError(400, 'EMPTY_PAYLOAD', 'size_bytes must be greater than 0');
  }
  if (raw > MAX_ATTACHMENT_BYTES) {
    throw new McpDriveUploadError(
      413,
      'FILE_TOO_LARGE',
      `A file can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
    );
  }
  return raw;
}

function normalizeExpectedSha256(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new McpDriveUploadError(400, 'INVALID_SHA256', 'expected_sha256 must be a 64-character hex SHA-256 digest');
  }
  const match = SHA256_HEX_RE.exec(raw.trim());
  if (!match) {
    throw new McpDriveUploadError(
      400,
      'INVALID_SHA256',
      'expected_sha256 must be a 64-character hex SHA-256 digest (optionally prefixed with sha256:)',
    );
  }
  return `sha256:${match[1]!.toLowerCase()}`;
}

function deriveSigningKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('deft:mcp-drive-upload-key:v1').digest();
}

function signTicket(ticket: UploadTicket, secret: string): string {
  const canonical = JSON.stringify([
    'v1',
    ticket.uploadId,
    ticket.orgId,
    ticket.userId,
    ticket.mode,
    ticket.driveId ?? '',
    ticket.folderId ?? '',
    ticket.fileId ?? '',
    ticket.name ?? '',
    ticket.mimeType,
    ticket.sizeBytes,
    ticket.expectedSha256 ?? '',
    ticket.expiresAt,
  ]);
  const mac = createHmac('sha256', deriveSigningKey(secret)).update(canonical).digest('base64url');
  return `${TOKEN_PREFIX}${mac}`;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function toReadableStream(body: ReadableStream<Uint8Array> | Uint8Array): ReadableStream<Uint8Array> {
  if (!(body instanceof Uint8Array)) return body;
  const copy = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy.byteLength > 0) controller.enqueue(copy);
      controller.close();
    },
  });
}

export type McpDriveUploadService = {
  prepare(params: PrepareMcpDriveUploadParams): Promise<PreparedMcpDriveUpload>;
  receive(
    uploadId: string,
    token: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    contentType?: string,
    options?: ReceiveMcpDriveUploadOptions,
  ): Promise<ReceivedMcpDriveUpload>;
  finalize(params: FinalizeMcpDriveUploadParams): Promise<FinalizedMcpDriveUpload>;
  peekSlotUserId(uploadId: string, token: string): string | null;
  clear(): void;
  size(): number;
};

export function createMcpDriveUploadService(
  overrides: Partial<McpDriveUploadDeps> = {},
): McpDriveUploadService {
  const deps: McpDriveUploadDeps = { ...defaultDeps(), ...overrides };
  const tickets = new Map<string, UploadTicket>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  function ensureSweepTimer(): void {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      sweepExpired(deps.now());
      if (tickets.size === 0 && sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    }, Math.min(deps.ttlMs, 60_000));
    sweepTimer.unref?.();
  }

  function discardTicketStaged(ticket: UploadTicket): void {
    if (!ticket.stagedUpload) return;
    const key = ticket.stagedUpload.storageKey;
    ticket.stagedUpload = null;
    void deps.discardDriveFile(key).catch(() => undefined);
  }

  function sweepExpired(nowMs: number): void {
    for (const [id, ticket] of tickets.entries()) {
      if (ticket.state === 'receiving' || ticket.state === 'finalizing') continue;
      if (nowMs > ticket.expiresAt) {
        discardTicketStaged(ticket);
        tickets.delete(id);
      }
    }
  }

  function ensureCapacity(nowMs: number): void {
    sweepExpired(nowMs);
    if (tickets.size < deps.maxTickets) return;
    // Prefer evicting completed/failed tickets before active pending/uploaded ones.
    for (const [id, ticket] of tickets.entries()) {
      if (tickets.size < deps.maxTickets) break;
      if (ticket.state === 'finalized' || ticket.state === 'failed') {
        discardTicketStaged(ticket);
        tickets.delete(id);
      }
    }
    for (const [id, ticket] of tickets.entries()) {
      if (tickets.size < deps.maxTickets) break;
      if (ticket.state === 'receiving' || ticket.state === 'finalizing') continue;
      discardTicketStaged(ticket);
      tickets.delete(id);
    }
  }

  function verifyTicketToken(ticket: UploadTicket, token: string): boolean {
    if (!token || !token.startsWith(TOKEN_PREFIX)) return false;
    const expected = signTicket(ticket, deps.signingSecret());
    return constantTimeStringEqual(expected, token);
  }

  return {
    async prepare(params: PrepareMcpDriveUploadParams): Promise<PreparedMcpDriveUpload> {
      if (!deps.driveFilesEnabled()) {
        throw new McpDriveUploadError(404, 'DRIVE_FILES_DISABLED', 'Drive files are disabled');
      }
      const mode = params.mode;
      if (mode !== 'create' && mode !== 'new_version') {
        throw new McpDriveUploadError(400, 'INVALID_MODE', "mode must be 'create' or 'new_version'");
      }
      const mimeType = normalizeMimeType(params.mime_type);
      const sizeBytes = normalizeSizeBytes(params.size_bytes);
      const expectedSha256 = normalizeExpectedSha256(params.expected_sha256);

      let driveId: string | null = null;
      let folderId: string | null = null;
      let fileId: string | null = null;
      let name: string | null = null;

      if (mode === 'create') {
        driveId = typeof params.drive_id === 'string' ? params.drive_id.trim() : '';
        if (!driveId) {
          throw new McpDriveUploadError(400, 'VALIDATION_ERROR', "drive_id is required when mode is 'create'");
        }
        if (params.folder_id !== undefined && params.folder_id !== null) {
          if (typeof params.folder_id !== 'string' || !params.folder_id.trim()) {
            throw new McpDriveUploadError(400, 'VALIDATION_ERROR', 'folder_id must be a non-empty string or null');
          }
          folderId = params.folder_id.trim();
        }
        const cleaned = typeof params.name === 'string' ? deps.cleanDriveFileName(params.name) : null;
        if (!cleaned) {
          throw new McpDriveUploadError(400, 'INVALID_NAME', 'Give the file a name of 1 to 255 characters');
        }
        name = cleaned;
        await deps.precheckUpload(params.actor, driveId, folderId);
      } else {
        fileId = typeof params.file_id === 'string' ? params.file_id.trim() : '';
        if (!fileId) {
          throw new McpDriveUploadError(400, 'VALIDATION_ERROR', "file_id is required when mode is 'new_version'");
        }
        if (typeof params.name === 'string' && params.name.trim()) {
          const cleaned = deps.cleanDriveFileName(params.name);
          if (!cleaned) {
            throw new McpDriveUploadError(400, 'INVALID_NAME', 'Give the file a name of 1 to 255 characters');
          }
          name = cleaned;
        }
        await deps.precheckNewVersion(params.actor, fileId);
      }

      const nowMs = deps.now();
      ensureCapacity(nowMs);

      const uploadId = randomUUID();
      const ticket: UploadTicket = {
        uploadId,
        orgId: params.actor.org_id,
        userId: params.actor.id,
        mode,
        driveId,
        folderId,
        fileId,
        name,
        mimeType,
        sizeBytes,
        expectedSha256,
        createdAt: nowMs,
        expiresAt: nowMs + deps.ttlMs,
        state: 'pending',
        stagedUpload: null,
        receivedSha256: null,
        finalizedFile: null,
      };

      tickets.set(uploadId, ticket);
      ensureSweepTimer();
      const uploadToken = signTicket(ticket, deps.signingSecret());
      const uploadUrl = `${deps.apiBaseUrl()}/api/mcp-drive-upload/${uploadId}`;

      return {
        upload_id: uploadId,
        upload_token: uploadToken,
        upload_url: uploadUrl,
        method: 'PUT',
        headers: {
          'X-Deft-Upload-Token': uploadToken,
          'Content-Type': mimeType,
          'Content-Length': String(sizeBytes),
        },
        expires_at: new Date(ticket.expiresAt).toISOString(),
        max_bytes: MAX_ATTACHMENT_BYTES,
        size_bytes: sizeBytes,
        mode,
        auth_note:
          'Upload raw binary bytes directly via HTTP PUT to upload_url with the single-use X-Deft-Upload-Token header (no web JWT required), then call drive_upload_finalize.',
      };
    },

    async receive(
      uploadId: string,
      token: string,
      body: ReadableStream<Uint8Array> | Uint8Array,
      contentType?: string,
      options: ReceiveMcpDriveUploadOptions = {},
    ): Promise<ReceivedMcpDriveUpload> {
      if (!deps.driveFilesEnabled()) {
        throw new McpDriveUploadError(404, 'DRIVE_FILES_DISABLED', 'Drive files are disabled');
      }
      if (!UPLOAD_ID_RE.test(uploadId)) {
        throw new McpDriveUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload ticket not found or expired');
      }
      const ticket = tickets.get(uploadId);
      if (!ticket) {
        throw new McpDriveUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload ticket not found or expired');
      }
      if (!verifyTicketToken(ticket, token)) {
        throw new McpDriveUploadError(401, 'INVALID_UPLOAD_TOKEN', 'Invalid upload token');
      }
      if (
        options.authenticatedUser
        && (options.authenticatedUser.id !== ticket.userId || options.authenticatedUser.org_id !== ticket.orgId)
      ) {
        throw new McpDriveUploadError(
          403,
          'UPLOAD_ACTOR_MISMATCH',
          'Upload ticket belongs to a different user or workspace',
        );
      }

      // Check single-use/in-flight state BEFORE expiry so an expired PUT can
      // never discard bytes currently being received or finalized.
      if (ticket.state !== 'pending') {
        throw new McpDriveUploadError(409, 'UPLOAD_ALREADY_USED', 'Upload ticket has already been used');
      }

      const nowMs = deps.now();
      if (nowMs > ticket.expiresAt) {
        discardTicketStaged(ticket);
        tickets.delete(uploadId);
        throw new McpDriveUploadError(410, 'UPLOAD_EXPIRED', 'Upload ticket has expired');
      }

      // Enforce prepared MIME type when Content-Type is sent.
      if (typeof contentType === 'string' && contentType.trim()) {
        const incomingMime = contentType.slice(0, 200).split(';', 1)[0]!.trim().toLowerCase();
        if (incomingMime && incomingMime !== ticket.mimeType) {
          throw new McpDriveUploadError(
            415,
            'MIME_TYPE_MISMATCH',
            `Content-Type "${incomingMime}" does not match prepared mime_type "${ticket.mimeType}"`,
          );
        }
      }

      if (options.declaredLength !== undefined && options.declaredLength !== null) {
        if (!Number.isSafeInteger(options.declaredLength) || options.declaredLength <= 0) {
          throw new McpDriveUploadError(400, 'EMPTY_PAYLOAD', 'Upload body must not be empty');
        }
        if (options.declaredLength > MAX_ATTACHMENT_BYTES) {
          throw new McpDriveUploadError(
            413,
            'FILE_TOO_LARGE',
            `A file can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
          );
        }
        if (options.declaredLength !== ticket.sizeBytes) {
          throw new McpDriveUploadError(
            400,
            'SIZE_MISMATCH',
            'Content-Length does not match the prepared size_bytes',
          );
        }
      }

      if (body instanceof Uint8Array) {
        if (body.byteLength <= 0) {
          ticket.state = 'failed';
          throw new McpDriveUploadError(400, 'EMPTY_PAYLOAD', 'Upload body must not be empty');
        }
        if (body.byteLength > MAX_ATTACHMENT_BYTES) {
          ticket.state = 'failed';
          throw new McpDriveUploadError(
            413,
            'FILE_TOO_LARGE',
            `A file can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
          );
        }
      }

      // Single-use transition before awaiting I/O so concurrent PUTs cannot race.
      ticket.state = 'receiving';
      const filenameHint = ticket.name ?? 'upload.bin';
      const storageKey = deps.driveFileStorageKey(filenameHint);
      const declaredMimeType = ticket.mimeType;

      try {
        const streamed = await deps.writeDriveFileStream(
          storageKey,
          toReadableStream(body),
          ticket.sizeBytes,
          options.signal,
        );

        if (ticket.expectedSha256 && !constantTimeStringEqual(streamed.contentSha256, ticket.expectedSha256)) {
          throw new McpDriveUploadError(
            422,
            'SHA256_MISMATCH',
            'Uploaded content SHA-256 does not match expected_sha256',
          );
        }

        const processing = deps.driveFileProcessing(deps.processAttachmentHead({
          filename: filenameHint,
          declaredMimeType,
          head: streamed.head,
          totalBytes: streamed.size,
          contentSha256: streamed.contentSha256,
        }));

        ticket.stagedUpload = {
          storageKey,
          size: streamed.size,
          declaredMimeType,
          processing,
        };
        ticket.receivedSha256 = streamed.contentSha256;
        ticket.state = 'uploaded';

        return {
          upload_id: ticket.uploadId,
          received: true,
          size_bytes: streamed.size,
          content_sha256: streamed.contentSha256,
          detected_mime_type: processing.detectedMimeType,
          expires_at: new Date(ticket.expiresAt).toISOString(),
        };
      } catch (error) {
        ticket.stagedUpload = null;
        ticket.state = 'failed';
        await deps.discardDriveFile(storageKey).catch(() => undefined);
        throw error;
      }
    },

    async finalize(params: FinalizeMcpDriveUploadParams): Promise<FinalizedMcpDriveUpload> {
      if (!deps.driveFilesEnabled()) {
        throw new McpDriveUploadError(404, 'DRIVE_FILES_DISABLED', 'Drive files are disabled');
      }
      const uploadId = typeof params.upload_id === 'string' ? params.upload_id.trim() : '';
      if (!uploadId || !UPLOAD_ID_RE.test(uploadId)) {
        throw new McpDriveUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload ticket not found or expired');
      }
      const ticket = tickets.get(uploadId);
      if (!ticket) {
        throw new McpDriveUploadError(404, 'UPLOAD_NOT_FOUND', 'Upload ticket not found or expired');
      }

      // Check ticket owner before revealing any ticket state (fail closed on cross-user/cross-org calls).
      if (ticket.orgId !== params.actor.org_id || ticket.userId !== params.actor.id) {
        throw new McpDriveUploadError(
          403,
          'UPLOAD_FORBIDDEN',
          'You cannot finalize an upload created by another user or workspace',
        );
      }

      // Check in-flight upload/finalization BEFORE expiry so a late retry after
      // expiry cannot discard bytes while receive() or finalize() is in flight.
      if (ticket.state === 'receiving') {
        throw new McpDriveUploadError(
          409,
          'UPLOAD_NOT_RECEIVED',
          'Binary payload is currently being uploaded to upload_url; retry shortly',
        );
      }
      if (ticket.state === 'finalizing') {
        throw new McpDriveUploadError(
          409,
          'UPLOAD_FINALIZING',
          'Upload is currently being finalized; retry shortly',
        );
      }

      const nowMs = deps.now();
      if (nowMs > ticket.expiresAt) {
        discardTicketStaged(ticket);
        tickets.delete(uploadId);
        throw new McpDriveUploadError(410, 'UPLOAD_EXPIRED', 'Upload ticket has expired');
      }

      // Idempotent replay of an already-finalized upload re-verifies live
      // Drive access before returning cached file metadata.
      if (ticket.state === 'finalized' && ticket.finalizedFile) {
        if (ticket.mode === 'create') {
          await deps.precheckUpload(params.actor, ticket.driveId!, ticket.folderId);
        } else {
          await deps.precheckNewVersion(params.actor, ticket.fileId!);
        }
        return {
          finalized: true,
          idempotent_replay: true,
          mode: ticket.mode,
          upload_id: ticket.uploadId,
          file: ticket.finalizedFile,
        };
      }

      if (ticket.state === 'pending') {
        throw new McpDriveUploadError(
          409,
          'UPLOAD_NOT_RECEIVED',
          'Binary payload has not been uploaded to upload_url yet',
        );
      }
      if (ticket.state !== 'uploaded' || !ticket.stagedUpload) {
        throw new McpDriveUploadError(
          409,
          'UPLOAD_INVALID_STATE',
          'Upload ticket is no longer valid and cannot be finalized',
        );
      }

      ticket.state = 'finalizing';
      const staged = ticket.stagedUpload;

      try {
        // Re-check live Drive access at finalize time so revoked access fails closed.
        if (ticket.mode === 'create') {
          await deps.precheckUpload(params.actor, ticket.driveId!, ticket.folderId);
        } else {
          await deps.precheckNewVersion(params.actor, ticket.fileId!);
        }

        const file = ticket.mode === 'create'
          ? await deps.createDriveFile(params.actor, {
              driveId: ticket.driveId!,
              folderId: ticket.folderId,
              name: ticket.name!,
              upload: staged,
            })
          : await deps.addDriveFileVersion(params.actor, ticket.fileId!, staged);

        ticket.stagedUpload = null;
        ticket.finalizedFile = file;
        ticket.state = 'finalized';

        return {
          finalized: true,
          idempotent_replay: false,
          mode: ticket.mode,
          upload_id: ticket.uploadId,
          file,
        };
      } catch (error) {
        ticket.stagedUpload = null;
        ticket.state = 'failed';
        await deps.discardDriveFile(staged.storageKey, ticket.orgId, error).catch(() => undefined);
        throw error;
      }
    },

    peekSlotUserId(uploadId: string, token: string): string | null {
      if (!UPLOAD_ID_RE.test(uploadId)) return null;
      const ticket = tickets.get(uploadId);
      if (!ticket || !verifyTicketToken(ticket, token)) return null;
      return ticket.userId;
    },

    clear(): void {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      for (const ticket of tickets.values()) discardTicketStaged(ticket);
      tickets.clear();
    },

    size(): number {
      return tickets.size;
    },
  };
}

let defaultService: McpDriveUploadService = createMcpDriveUploadService();

export function prepareMcpDriveUpload(
  params: PrepareMcpDriveUploadParams,
): Promise<PreparedMcpDriveUpload> {
  return defaultService.prepare(params);
}

export function receiveMcpDriveUpload(
  uploadId: string,
  token: string,
  body: ReadableStream<Uint8Array> | Uint8Array,
  contentType?: string,
  options?: ReceiveMcpDriveUploadOptions,
): Promise<ReceivedMcpDriveUpload> {
  return defaultService.receive(uploadId, token, body, contentType, options);
}

export function finalizeMcpDriveUpload(
  params: FinalizeMcpDriveUploadParams,
): Promise<FinalizedMcpDriveUpload> {
  return defaultService.finalize(params);
}

export function peekMcpDriveUploadSlotUserId(uploadId: string, token: string): string | null {
  return defaultService.peekSlotUserId(uploadId, token);
}

/** Test-only hook to swap the default service's dependencies without touching a database. */
export function setDefaultMcpDriveUploadServiceForTest(service: McpDriveUploadService | null): void {
  defaultService = service ?? createMcpDriveUploadService();
}
