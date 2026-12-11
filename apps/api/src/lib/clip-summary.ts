import { z } from 'zod';

const clipSummaryItemSchema = z.string().trim().min(1).max(500);

export const clipSummarySchema = z.object({
  tldr: z.string().trim().max(1200),
  decisions: z.array(clipSummaryItemSchema).max(20),
  actions: z.array(clipSummaryItemSchema).max(20),
  blockers: z.array(clipSummaryItemSchema).max(20),
}).strict();

export type ClipSummary = z.infer<typeof clipSummarySchema>;

export function parseClipSummaryJson(value: string): ClipSummary | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return null;
  }

  const parsed = clipSummarySchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

/** The recorder's limit (ClipRecorder MAX_DURATION): a voice message is at most 5 minutes. */
export const CLIP_MAX_RECORDED_SECONDS = 300;

/**
 * The length the recorder sent with an upload, in whole seconds, or null when it
 * sent none or nothing usable. It is the sender's own claim, so it is kept within
 * the recorder's limit.
 */
export function parseRecordedSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\s*\d+\s*$/.test(value)) return null;
  return Math.min(CLIP_MAX_RECORDED_SECONDS, Number.parseInt(value, 10));
}

/**
 * The length the chat card shows, in whole seconds: what transcription heard when
 * there is a transcript, otherwise what the recorder sent. Self-hosted Deft has no
 * transcription by default, so the recorded length is the usual one.
 */
export function clipCardSeconds(
  transcribedSeconds: number | null | undefined,
  recordedSeconds: number | null | undefined,
): number {
  const whole = (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  return whole(transcribedSeconds) || whole(recordedSeconds);
}
