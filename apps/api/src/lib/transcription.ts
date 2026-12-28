// Unified transcription provider — supports local Whisper, OpenAI Whisper API, Deepgram.
// Provider precedence: per-org config (`orgs.ai_config.transcription.provider`)
// → env.TRANSCRIPTION_PROVIDER (defaults to 'local').
import { eq } from 'drizzle-orm';
import { db } from './db.js';
import { orgs } from '@deft/db/schema';
import { env } from './env.js';
import { environmentAiAddress, transcriptionProviderAllowed } from './ai-provider-address.js';
import { readFile } from 'node:fs/promises';
import { assertNotPaused } from './paused-start.js';
import { clipContentType, clipFormatOfFile } from './clip-format.js';

export type TranscriptSegment = {
  start: number; // seconds
  end: number;
  text: string;
  speaker?: string;
};

export type TranscriptionResult = {
  text: string;
  segments: TranscriptSegment[];
  language?: string;
  model: string;
  duration_s: number;
};

// ─── Local Whisper (self-hosted faster-whisper container) ───
async function transcribeLocal(audioPath: string): Promise<TranscriptionResult> {
  const fileBuffer = await readFile(audioPath);
  const formData = new FormData();
  formData.append('file', new Blob([fileBuffer]), `audio.${clipFormatOfFile(audioPath)}`);
  formData.append('response_format', 'verbose_json');

  // Hosted mode never reaches here (see effectiveTranscriptionProvider); the
  // environment address is ignored there all the same.
  const whisperUrl = environmentAiAddress(env.WHISPER_URL);
  if (!whisperUrl) throw new Error('Local transcription is not available');
  const res = await fetch(`${whisperUrl}/v1/audio/transcriptions`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    // The status only: a provider's answer can quote part of the key, and this
    // message is stored on the clip, where every viewer can read it.
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Local Whisper failed (${res.status})`);
  }

  const data = await res.json() as {
    text: string;
    segments?: { start: number; end: number; text: string }[];
    language?: string;
    duration?: number;
  };

  return {
    text: data.text || '',
    segments: (data.segments || []).map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text.trim(),
    })),
    language: data.language,
    model: 'whisper-local',
    duration_s: data.duration || 0,
  };
}

// ─── OpenAI Whisper API (or any OpenAI-compatible transcription endpoint) ───
const OPENAI_TRANSCRIPTION_BASE_URL = 'https://api.openai.com/v1';
// whisper-1 alone gives the time of each passage, which the transcript shows as places to play from. OpenAI ends it on
// 26 February 2027. From then on its successor answers, with the words alone.
const DEFAULT_MODEL = 'whisper-1';
const NEXT_MODEL = 'gpt-transcribe';
let defaultModelEnded = false;

/** Whether the answer says that this model is not there (any more), and not that something else is wrong. */
async function saysModelIsGone(res: Response): Promise<boolean> {
  return [400, 403, 404].includes(res.status) && /\bmodel_not_found\b/.test(await res.clone().text().catch(() => ''));
}

async function transcribeOpenAI(audioPath: string): Promise<TranscriptionResult> {
  const baseUrl = (environmentAiAddress(env.TRANSCRIPTION_OPENAI_BASE_URL) || OPENAI_TRANSCRIPTION_BASE_URL).replace(/\/+$/, '');
  let model = env.TRANSCRIPTION_OPENAI_MODEL || (defaultModelEnded && baseUrl === OPENAI_TRANSCRIPTION_BASE_URL ? NEXT_MODEL : DEFAULT_MODEL);
  const apiKey = env.TRANSCRIPTION_OPENAI_API_KEY || env.OPENAI_API_KEY;
  // OpenAI itself always needs a key; a self-hosted compatible endpoint may not.
  if (!apiKey && baseUrl === OPENAI_TRANSCRIPTION_BASE_URL) {
    throw new Error('OPENAI_API_KEY not set for transcription');
  }

  const fileBuffer = await readFile(audioPath);
  const send = () => {
    const formData = new FormData();
    formData.append('file', new Blob([fileBuffer]), `audio.${clipFormatOfFile(audioPath)}`);
    formData.append('model', model);
    // OpenAI's `gpt-` models know neither the long form nor times, and refuse a request that asks for them.
    const wordsAlone = model.startsWith('gpt-');
    formData.append('response_format', wordsAlone ? 'json' : 'verbose_json');
    if (!wordsAlone) formData.append('timestamp_granularities[]', 'segment');
    return fetch(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      body: formData,
    });
  };

  let res = await send();
  if (!env.TRANSCRIPTION_OPENAI_MODEL && model === DEFAULT_MODEL && baseUrl === OPENAI_TRANSCRIPTION_BASE_URL) {
    const gone = await saysModelIsGone(res);
    // A 404 that does not name the model can be a passing fault: the next one answers this time, and the first is asked again.
    if (gone || res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      model = NEXT_MODEL;
      res = await send();
      defaultModelEnded = gone && res.ok;
    }
  }

  if (!res.ok) {
    // The status only: a provider's answer can quote part of the key, and this
    // message is stored on the clip, where every viewer can read it.
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`OpenAI Whisper failed (${res.status})`);
  }

  const data = await res.json() as {
    text: string;
    segments?: { start: number; end: number; text: string }[];
    language?: string;
    languages?: { code: string }[];
    duration?: number;
  };

  return {
    text: data.text || '',
    segments: (data.segments || []).map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text.trim(),
    })),
    language: data.language ?? data.languages?.[0]?.code,
    model,
    duration_s: data.duration || 0,
  };
}

// ─── Deepgram ───
async function transcribeDeepgram(audioPath: string): Promise<TranscriptionResult> {
  const apiKey = env.DEEPGRAM_API_KEY;
  if (!apiKey) throw new Error('DEEPGRAM_API_KEY not set for transcription');

  const fileBuffer = await readFile(audioPath);

  const res = await fetch('https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&utterances=true&punctuate=true', {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': clipContentType(clipFormatOfFile(audioPath)),
    },
    body: fileBuffer,
  });

  if (!res.ok) {
    // The status only: a provider's answer can quote part of the key, and this
    // message is stored on the clip, where every viewer can read it.
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Deepgram failed (${res.status})`);
  }

  const data = await res.json() as any;
  const channel = data.results?.channels?.[0];
  const alt = channel?.alternatives?.[0];
  const words = alt?.words || [];

  // Build segments from utterances or word groups
  const utterances = data.results?.utterances || [];
  const segments: TranscriptSegment[] = utterances.length > 0
    ? utterances.map((u: any) => ({
        start: u.start,
        end: u.end,
        text: u.transcript.trim(),
        speaker: u.speaker !== undefined ? `Speaker ${u.speaker}` : undefined,
      }))
    : words.length > 0
      ? [{ start: words[0].start, end: words[words.length - 1].end, text: alt.transcript }]
      : [];

  return {
    text: alt?.transcript || '',
    segments,
    language: channel?.detected_language,
    model: 'deepgram-nova-2',
    duration_s: data.metadata?.duration || 0,
  };
}

type StoredTranscriptionConfig = {
  transcription?: { provider?: 'local' | 'openai' | 'deepgram' };
};

export type TranscriptionProvider = 'local' | 'openai' | 'deepgram';

/**
 * The provider transcription will use: the org's choice, else the
 * environment's. Hosted mode never uses local Whisper (a stored `local` is
 * passed over, and an environment default of `local` means no provider).
 * Self-hosted: exactly as before.
 */
export function effectiveTranscriptionProvider(orgChoice: unknown): TranscriptionProvider | 'none' {
  const stored = orgChoice === 'local' || orgChoice === 'openai' || orgChoice === 'deepgram' ? orgChoice : undefined;
  const choice = stored && transcriptionProviderAllowed(stored) ? stored : env.TRANSCRIPTION_PROVIDER;
  return transcriptionProviderAllowed(choice) ? choice : 'none';
}

async function resolveProvider(orgId: string | null | undefined): Promise<TranscriptionProvider | 'none'> {
  let p: unknown;
  if (orgId) {
    try {
      const [row] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
      const cfg = (row?.ai_config ?? {}) as StoredTranscriptionConfig;
      p = cfg.transcription?.provider;
    } catch {
      // fall through to env
    }
  }
  return effectiveTranscriptionProvider(p);
}

// ─── Public API ───
export async function transcribe(audioPath: string, orgId?: string | null): Promise<TranscriptionResult> {
  assertNotPaused('the transcription provider');
  const provider = await resolveProvider(orgId);

  switch (provider) {
    case 'none':
      throw new Error('No transcription provider is configured');
    case 'local':
      return transcribeLocal(audioPath);
    case 'deepgram':
      return transcribeDeepgram(audioPath);
    case 'openai':
    default:
      return transcribeOpenAI(audioPath);
  }
}
