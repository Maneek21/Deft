import { join } from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import { clipFormatOfFile } from '../clip-format.js';
import { accessibleClipSql } from '../clip-visibility.js';
import { copyStoredFile, NOT_COPIED, uploadFolders, type AttachmentOptions } from './attachments.js';
import { col } from './datasets.js';
import { exportableMessage, exportableProject, exportableTask } from './datasets-content.js';
import { memberId, spaceReadable, workspaceAuthor, type ExportContext } from './scope.js';
import type { Snapshot } from './snapshot.js';
import type { ArchiveWriter } from './writer.js';

/** The part of the uploads folder that holds the recordings (lib/uploaded-media.ts, clipFiles). */
const FOLDER = 'clips';

/** What a message that shows a voice message holds as its text: `[[clip:<id>:<state>]]`. */
const VOICE_MARKER = /\[\[clip:([^:\]]+):[^\]]+\]\]/g;

/** A message's text without the markers of `held`, the voice messages shown with it. Any other text stays as it was written. */
export function textWithoutVoices(content: string, held: readonly string[]): string {
  if (held.length === 0 && content.trim().replace(VOICE_MARKER, '') === '' && content.trim() !== '') return 'Voice message (not in this export)';
  return content.replace(VOICE_MARKER, (marker, id: string) => held.includes(id) ? '' : marker);
}

/** The recording's name in the archive; its format is the ending of the stored file. */
export const voiceFileName = (storageKey: string) => `voice-message.${clipFormatOfFile(storageKey)}`;

/**
 * The voice messages the export holds. The whole workspace: every one that is
 * not deleted, nor on a deleted message. One person: those they can play in
 * Deft (accessibleClipSql, the rule of GET /api/clips/:id/media).
 */
function exportableVoiceSql(ctx: ExportContext): SQL {
  const userId = memberId(ctx);
  return sql`(clips.org_id = ${ctx.orgId} AND clips.is_deleted = false
    AND (clips.message_id IS NULL OR ${exportableMessage(ctx, col('clips.message_id'))})
    AND ${userId ? accessibleClipSql(ctx.orgId, userId, 'read') : sql`true`})`;
}

/** The voice messages of messages, one row per message with a list, for the readable conversations. */
export function voicesOfMessagesSql(ctx: ExportContext): SQL {
  return sql`SELECT clips.message_id, json_agg(json_build_object('id', clips.id, 'storage_key', clips.file_key,
      'duration_s', clips.duration_s, 'transcript', clips.transcript) ORDER BY clips.created_at, clips.id) AS voices
    FROM clips WHERE clips.message_id IS NOT NULL AND ${exportableVoiceSql(ctx)} GROUP BY clips.message_id`;
}

/** `value` (a column that holds JSON) as a list, or an empty one for anything else. */
const asList = (value: SQL) => sql`(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END)`;
/** The texts of such a list. */
const texts = (value: SQL) => sql`(SELECT coalesce(jsonb_agg(entry ORDER BY place), '[]') FROM jsonb_array_elements(${asList(value)}) WITH ORDINALITY AS listed(entry, place)
  WHERE jsonb_typeof(entry) = 'string')`;
/** The value when it is of that kind, or nothing. */
const only = (kind: 'number' | 'string', value: SQL) => sql`CASE WHEN jsonb_typeof(${value}) = ${kind} THEN ${value} END`;

function voiceMessagesQuery(ctx: ExportContext): SQL {
  return sql`SELECT clips.id, clips.message_id,
      (SELECT voice_space.id FROM spaces voice_space WHERE voice_space.id = clips.space_id AND voice_space.org_id = ${ctx.orgId}
        AND ${spaceReadable(ctx, col('voice_space.id'), col('voice_space.org_id'))}) AS space_id,
      -- What it was recorded for, when that is in the export too.
      CASE WHEN clips.context_type = 'task' AND ${exportableTask(ctx, col('clips.context_id'))} THEN clips.context_id END AS task_id,
      CASE WHEN clips.context_type = 'project' THEN (SELECT export_project.id FROM projects export_project
        WHERE export_project.id = clips.context_id AND export_project.org_id = ${ctx.orgId} AND export_project.is_deleted = false
          AND ${exportableProject(ctx)}) END AS project_id,
      ${workspaceAuthor(ctx, col('clips.created_by'))} AS user_id, clips.duration_s, clips.mime_type, clips.file_size AS size_bytes,
      clips.file_key AS storage_key, clips.transcript,
      -- Only the parts Deft writes (workers/handlers/clip-process.ts), never the stored JSON as it is.
      (SELECT jsonb_agg(jsonb_build_object('start', ${only('number', sql`part->'start'`)}, 'end', ${only('number', sql`part->'end'`)},
          'text', ${only('string', sql`part->'text'`)}, 'speaker', ${only('string', sql`part->'speaker'`)}) ORDER BY place)
        FROM jsonb_array_elements(${asList(col('clips.segments'))}) WITH ORDINALITY AS timed(part, place)) AS segments,
      CASE WHEN jsonb_typeof(clips.summary) = 'object' THEN jsonb_build_object('tldr', ${only('string', sql`clips.summary->'tldr'`)}, 'decisions', ${texts(sql`clips.summary->'decisions'`)},
        'actions', ${texts(sql`clips.summary->'actions'`)}, 'blockers', ${texts(sql`clips.summary->'blockers'`)}) END AS summary,
      clips.created_at,
      EXISTS (SELECT 1 FROM clips other WHERE lower(other.file_key) = lower(clips.file_key) AND other.org_id <> ${ctx.orgId}) AS storage_shared
    FROM clips WHERE ${exportableVoiceSql(ctx)} ORDER BY clips.created_at, clips.id`;
}

type VoiceRow = {
  id: string; message_id: string | null; space_id: string | null; task_id: string | null; project_id: string | null; user_id: string | null;
  duration_s: number | null; mime_type: string; size_bytes: number | null; storage_key: string; transcript: string | null;
  segments: unknown; summary: unknown; created_at: Date; storage_shared: boolean;
};

/**
 * Writes data/voice_messages.jsonl and the recordings, as exportAttachments
 * does for files, which has checked the database first: a recording that is
 * not included is listed in omissions.jsonl with the reason, and its text is
 * written all the same.
 */
export async function exportVoiceMessages(snapshot: Snapshot, writer: ArchiveWriter, ctx: ExportContext, uploadsDir: string,
  options: AttachmentOptions & Readonly<{ previousUploadsDir?: string }> = {}): Promise<{ path: string; records: number; files_copied: number }> {
  // Recordings from before 169 can be in the older folder (uploadsRoot, previousUploadsRoot).
  const folders = await uploadFolders([uploadsDir, options.previousUploadsDir].flatMap((root) => root ? [join(root, FOLDER)] : []));
  const list = await writer.jsonl('data/voice_messages.jsonl');
  let filesCopied = 0;
  for await (const row of snapshot.rows<VoiceRow>(voiceMessagesQuery(ctx))) {
    const { storage_key: storageKey, storage_shared: storageShared, size_bytes: sizeBytes, ...shown } = row;
    const result = options.singleWorkspaceDatabase !== true ? (options.leftOutReason ? { reason: options.leftOutReason } : NOT_COPIED)
      : await copyStoredFile(writer, folders, { id: row.id, filename: voiceFileName(storageKey), storage_key: storageKey, storage_shared: storageShared,
        size_bytes: sizeBytes, content_sha256: null, processing_status: null }, options.hooks ?? {});
    await list.write({
      ...shown, size_bytes: sizeBytes, sha256: 'sha256' in result ? result.sha256 : null,
      included: 'path' in result, archive_path: 'path' in result ? result.path : null,
    });
    if ('reason' in result) await writer.omit({ kind: 'voice message', id: row.id, reason: result.reason });
    else filesCopied += 1;
  }
  await list.close();
  return { path: 'data/voice_messages.jsonl', records: list.records, files_copied: filesCopied };
}
