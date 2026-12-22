import { MAX_ATTACHMENT_BYTES } from '../../../attachment-processor.js';
import { DriveFileRefusal } from '../../../drive-files.js';
import {
  McpDriveUploadError,
  finalizeMcpDriveUpload,
  prepareMcpDriveUpload,
  type McpDriveUploadMode,
} from '../../../mcp-drive-upload.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { id, write } from '../schema-helpers.js';
import { requireScope, type HumanToolContext, type HumanToolDescriptor } from '../shared.js';

function uploadToolError(error: unknown): ToolResult | null {
  if (error instanceof McpDriveUploadError || error instanceof DriveFileRefusal) {
    return errorResult(error.message);
  }
  return null;
}

export async function humanDriveUploadPrepare(
  args: Record<string, unknown>,
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;

  const mode = args.mode;
  if (mode !== 'create' && mode !== 'new_version') {
    return errorResult("mode must be 'create' or 'new_version'");
  }
  if (typeof args.mime_type !== 'string' || !args.mime_type.trim()) {
    return errorResult('mime_type is required');
  }
  if (typeof args.size_bytes !== 'number') {
    return errorResult('size_bytes must be an integer');
  }

  try {
    const prepared = await prepareMcpDriveUpload({
      actor: { id: ctx.user_id, org_id: ctx.org_id },
      mode: mode as McpDriveUploadMode,
      drive_id: typeof args.drive_id === 'string' ? args.drive_id : null,
      folder_id: typeof args.folder_id === 'string' ? args.folder_id : null,
      file_id: typeof args.file_id === 'string' ? args.file_id : null,
      name: typeof args.name === 'string' ? args.name : null,
      mime_type: args.mime_type,
      size_bytes: args.size_bytes,
      expected_sha256: typeof args.expected_sha256 === 'string' ? args.expected_sha256 : null,
    });
    return textResult(prepared);
  } catch (error) {
    const refusal = uploadToolError(error);
    if (refusal) return refusal;
    throw error;
  }
}

export async function humanDriveUploadFinalize(
  args: Record<string, unknown>,
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;

  const uploadId = typeof args.upload_id === 'string' ? args.upload_id.trim() : '';
  if (!uploadId) {
    return errorResult('upload_id is required');
  }

  try {
    const finalized = await finalizeMcpDriveUpload({
      actor: { id: ctx.user_id, org_id: ctx.org_id },
      upload_id: uploadId,
    });
    return textResult(finalized);
  } catch (error) {
    const refusal = uploadToolError(error);
    if (refusal) return refusal;
    throw error;
  }
}

export const filesTools: HumanToolDescriptor[] = [
  {
    name: 'drive_upload_prepare',
    order: 106,
    mode: 'write',
    modeOrder: 41,
    scope: 'write:workspace',
    scopeOrder: 101,
    handler: humanDriveUploadPrepare,
    schemaOrder: 35,
    schema: () => write(
      'drive_upload_prepare',
      'Prepare Deft Drive Binary Upload',
      'Prepare a short-lived, single-use binary upload ticket to create a Drive file or upload a new version of an existing Drive file. Binary payloads stay outside model context: upload the raw bytes directly to the returned upload_url via HTTP PUT with X-Deft-Upload-Token, then call drive_upload_finalize.',
      {
        mode: {
          type: 'string',
          enum: ['create', 'new_version'],
          description: "Use 'create' to upload a new Drive file or 'new_version' to append a version to an existing Drive file.",
        },
        drive_id: id("Target Drive id. Required when mode is 'create'."),
        folder_id: {
          type: ['string', 'null'],
          description: "Optional folder id inside drive_id when mode is 'create'.",
        },
        file_id: id("Existing Drive file id. Required when mode is 'new_version'."),
        name: {
          type: 'string',
          description: "File name (1 to 255 characters). Required when mode is 'create'; optional filename hint when mode is 'new_version'.",
        },
        mime_type: {
          type: 'string',
          description: 'Declared MIME type of the binary payload (for example application/pdf or image/png).',
        },
        size_bytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ATTACHMENT_BYTES,
          description: 'Exact size in bytes of the binary payload.',
        },
        expected_sha256: {
          type: 'string',
          description: 'Optional SHA-256 hex digest (optionally prefixed with sha256:) verified when bytes are uploaded to upload_url.',
        },
      },
      ['mode', 'mime_type', 'size_bytes'],
    ),
  },
  {
    name: 'drive_upload_finalize',
    order: 107,
    mode: 'write',
    modeOrder: 42,
    scope: 'write:workspace',
    scopeOrder: 102,
    handler: humanDriveUploadFinalize,
    schemaOrder: 36,
    schema: () => write(
      'drive_upload_finalize',
      'Finalize Deft Drive Binary Upload',
      'Finalize a Drive binary upload after the raw bytes have been PUT directly to upload_url outside model context. Re-checks live Drive access and commits the new file or new version while preserving Drive version history. Safe to retry with the same upload_id.',
      {
        upload_id: id('Upload ticket id returned by drive_upload_prepare.'),
      },
      ['upload_id'],
    ),
  },
];
