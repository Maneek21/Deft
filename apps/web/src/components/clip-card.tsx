'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { ArrowRight, Play, Pause, FileText, Check, AlertTriangle, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import { api } from '@/lib/api';
import { sessionHeld } from '@/lib/session-writer';
import { ChatLoadError } from './chat-load-error';

type ClipSummary = {
  tldr: string;
  decisions: string[];
  actions: string[];
  blockers: string[];
};

type ClipData = {
  id: string;
  status: string;
  duration_s: number | null;
  transcript: string | null;
  summary: ClipSummary | null;
  segments: { start: number; end: number; text: string }[] | null;
  created_by: string;
  mode: string;
  whisper_model: string | null;
  created_at: string;
};

/**
 * The playing clip's length in seconds. A recording made in the browser usually
 * has no length in its file, so the browser reports Infinity (or NaN) until it has
 * read to the end; the length stored with the clip stands in.
 */
function playbackSeconds(audio: HTMLAudioElement, storedSeconds: number): number {
  return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : storedSeconds;
}

type ClipCardProps = {
  clipId: string;
  clipStatus?: string; // from message metadata for initial render
  clipSummary?: ClipSummary;
  clipDuration?: number;
  clipUserName?: string;
  clipHasTranscript?: boolean;
};

export function ClipCard({ clipId, clipStatus, clipSummary, clipDuration, clipUserName, clipHasTranscript }: ClipCardProps) {
  const [clip, setClip] = useState<ClipData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [clipDeleted, setClipDeleted] = useState(false);
  const [playFailed, setPlayFailed] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadingAudio = useRef<Promise<HTMLAudioElement | null> | null>(null);
  const onPage = useRef(false);
  const progressInterval = useRef<ReturnType<typeof setInterval>>(undefined);

  // Status from metadata or fetched clip
  const status = clip?.status || clipStatus || 'processing';
  const summary = clip?.summary || clipSummary;
  const durationS = clip?.duration_s || clipDuration || 0;
  // Read by the audio callbacks, which are made once per clip.
  const durationRef = useRef(durationS);
  useEffect(() => {
    durationRef.current = durationS;
  }, [durationS]);

  // Fetch full clip data when needed (transcript view or if no metadata)
  const fetchClip = useCallback(async () => {
    if (clip) return;
    setLoading(true);
    try {
      const res = await api.get(`/api/clips/${clipId}`);
      if (res.ok) {
        setClip(await res.json());
      } else if (res.status === 404) {
        setClipDeleted(true);
      }
      setLoadFailed(!res.ok);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [clipId, clip]);

  // Auto-fetch if we don't have summary data from metadata
  useEffect(() => {
    if (status === 'ready' && !summary) {
      fetchClip();
    }
  }, [status, summary, fetchClip]);

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, '0')}`;
  };

  // The /api/clips/:id/audio route is auth-gated under app.use('/api/*', authMiddleware).
  // The HTML <audio> element doesn't send Authorization headers, so a direct
  // src= URL gets a 401 → "NotSupportedError: Failed to load because no
  // supported source was found". Fetch the audio as a Blob through the
  // auth-aware api helper, then play from a blob: URL. Once for each card:
  // Play and the position line both ask for it.
  const loadAudio = useCallback((): Promise<HTMLAudioElement | null> => {
    const held = sessionHeld();
    const load = async () => {
      try {
        const res = await api.get(`/api/clips/${clipId}/audio`);
        if (!res.ok) {
          if (res.status === 404) setClipDeleted(true);
          console.error('[clip-card] audio fetch failed', res.status);
          return null;
        }
        const blob = await res.blob();
        // The card may be gone by now, and with it the button that stops the sound; or somebody else is signed in.
        if (!onPage.current || !held()) return null;
        const blobUrl = URL.createObjectURL(blob);
        const audio = new Audio(blobUrl);
        audioRef.current = audio;

        audio.onended = () => {
          setPlaying(false);
          setProgress(0);
          setCurrentTime(0);
          if (progressInterval.current) clearInterval(progressInterval.current);
        };

        audio.onplay = () => {
          progressInterval.current = setInterval(() => {
            const total = playbackSeconds(audio, durationRef.current);
            if (total > 0) {
              setProgress(Math.min(100, (audio.currentTime / total) * 100));
              setCurrentTime(audio.currentTime);
            }
          }, 100);
        };

        audio.onpause = () => {
          if (progressInterval.current) clearInterval(progressInterval.current);
        };
        return audio;
      } catch (err) {
        console.error('[clip-card] failed to load audio', err);
        return null;
      }
    };
    loadingAudio.current ??= load().then((audio) => {
      if (!audio) {
        loadingAudio.current = null;
        setPlayFailed(true);
      }
      return audio;
    });
    return loadingAudio.current;
  }, [clipId]);

  /** Plays from `seconds`, or from where the message stands. */
  const play = useCallback(async (seconds?: number) => {
    setPlayFailed(false);
    const audio = await loadAudio();
    if (!audio) return;
    if (seconds !== undefined) audio.currentTime = seconds;
    try {
      await audio.play();
      setPlaying(true);
    } catch (err) {
      console.error('[clip-card] play failed', err);
      setPlayFailed(true);
    }
  }, [loadAudio]);

  const togglePlay = () => {
    if (!playing) { void play(); return; }
    audioRef.current?.pause();
    setPlaying(false);
  };

  // Free the blob URL when this card unmounts so we don't leak the audio buffer.
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
      if (audioRef.current?.src.startsWith('blob:')) {
        URL.revokeObjectURL(audioRef.current.src);
      }
      if (progressInterval.current) clearInterval(progressInterval.current);
    };
  }, []);

  /** Moves to a place in the message, in percent of its length; it can be chosen before Play. */
  const seekTo = useCallback(async (percent: number) => {
    setPlayFailed(false);
    setProgress(percent);
    setCurrentTime((percent / 100) * durationRef.current);
    const audio = audioRef.current ?? await loadAudio();
    const total = audio ? playbackSeconds(audio, durationRef.current) : 0;
    if (!audio || !(total > 0)) {
      setProgress(0);
      setCurrentTime(0);
      return;
    }
    audio.currentTime = (percent / 100) * total;
    setCurrentTime(audio.currentTime);
  }, [loadAudio]);

  // Cleanup audio on unmount
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      if (progressInterval.current) clearInterval(progressInterval.current);
    };
  }, []);

  // ─── Processing state ───
  if (status === 'processing' || status === 'transcribing' || status === 'summarizing' || status === 'uploading') {
    return (
      <div className="deft-soft-card max-w-[420px] overflow-hidden">
        <div className="flex items-center gap-3 px-4 py-3">
          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--surface-container-high)' }}>
            <Loader2 size={16} aria-hidden="true" className="animate-spin" style={{ color: 'var(--on-surface-variant)' }} />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>
              Audio clip
            </p>
            <p className="text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
              {status === 'transcribing' ? 'Transcribing…' :
               status === 'summarizing' ? 'Generating summary…' :
               'Processing…'}
            </p>
          </div>
        </div>
        <div className="h-1" style={{ background: 'var(--surface-container-high)' }}>
          <div className="h-full rounded-r-full animate-pulse motion-reduce:animate-none"
            style={{ background: 'var(--primary-container)', width: status === 'summarizing' ? '75%' : '40%' }} />
        </div>
      </div>
    );
  }

  // ─── Failed state ───
  if (status === 'failed') {
    return (
      <div className="deft-soft-card flex max-w-[420px] items-center gap-3 px-4 py-3">
        <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--status-amber)' }} />
        <div>
          <p className="text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>Clip processing failed</p>
          <p className="text-[12px] leading-4" style={{ color: 'var(--outline)' }}>Please record and send the clip again.</p>
        </div>
      </div>
    );
  }

  // ─── Deleted state ───
  if (status === 'deleted' || clipDeleted) {
    return (
      <div className="deft-soft-card flex max-w-[420px] items-center gap-3 px-4 py-3">
        <p className="text-[13px] italic" style={{ color: 'var(--outline)' }}>This clip was deleted.</p>
      </div>
    );
  }

  // ─── Ready state — full clip card ───
  return (
    <div className="deft-soft-card max-w-[420px] overflow-hidden">
      {/* Header */}
      <div className="deft-label flex min-w-0 items-center gap-1 px-4 pt-3 pb-1">
        <span className="flex-shrink-0">
          Audio clip
        </span>
        {clipUserName && (
          <span className="min-w-0 truncate">
            · {clipUserName}
          </span>
        )}
        {durationS > 0 && (
          <span className="deft-num flex-shrink-0">
            · {formatTime(durationS)}
          </span>
        )}
      </div>

      {/* Summary */}
      {summary?.tldr && (
        <div className="px-4 py-2">
          <p className="text-[14px] leading-[21px]" style={{ color: 'var(--on-surface)' }}>
            {summary.tldr}
          </p>
        </div>
      )}

      {/* Decisions, Actions, Blockers */}
      {summary && (summary.decisions.length > 0 || summary.actions.length > 0 || summary.blockers.length > 0) && (
        <div className="px-4 pb-2 space-y-1.5">
          {summary.decisions.map((d, i) => (
            <div key={`d-${i}`} className="flex items-start gap-2 text-[13px] leading-[18px]"
              style={{ color: 'var(--on-surface-variant)' }}>
              <Check size={14} strokeWidth={1.5} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--status-green)' }} />
              <span>{d}</span>
            </div>
          ))}
          {summary.actions.map((a, i) => (
            <div key={`a-${i}`} className="flex items-start gap-2 text-[13px] leading-[18px]"
              style={{ color: 'var(--on-surface-variant)' }}>
              <ArrowRight size={14} strokeWidth={1.5} aria-hidden="true" className="mt-0.5 flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
              <span>{a}</span>
            </div>
          ))}
          {summary.blockers.map((b, i) => (
            <div key={`b-${i}`} className="flex items-start gap-2 text-[13px] leading-[18px]"
              style={{ color: 'var(--on-surface-variant)' }}>
              <AlertTriangle size={14} strokeWidth={1.5} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--status-amber)' }} />
              <span>{b}</span>
            </div>
          ))}
        </div>
      )}

      {/* Player */}
      <div className="px-4 py-2">
        <div className="flex items-center gap-2.5">
          <button type="button" onClick={togglePlay} aria-label={playing ? 'Pause voice message' : 'Play voice message'}
            className="deft-btn deft-btn-secondary min-w-8 flex-shrink-0 !px-0">
            {playing
              ? <Pause size={14} strokeWidth={1.5} fill="currentColor" />
              : <Play size={14} strokeWidth={1.5} fill="currentColor" style={{ marginLeft: '1px' }} />
            }
          </button>

          {/* The position: a thin line, under a range input that is as high as a finger and moves with the arrow keys. The
              input is wider than the line by its handle, so a press lands where it points. */}
          <div data-clip-seek className="relative flex h-8 min-w-0 flex-1 items-center rounded-full outline-offset-2 outline-[var(--primary-container)] has-[:focus-visible]:outline-2">
            <div className="w-full h-1.5 rounded-full relative" style={{ background: 'var(--surface-container-high)' }}>
              <div data-clip-progress className="h-full rounded-full transition-all duration-100 motion-reduce:transition-none"
                style={{ background: 'var(--primary-container)', width: `${progress}%` }} />
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step="any"
              value={progress}
              onChange={(event) => { void seekTo(Number(event.target.value)); }}
              aria-label="Position in the voice message"
              aria-valuetext={`${formatTime(currentTime)} of ${formatTime(durationS)}`}
              className="deft-control absolute -left-2 top-1/2 m-0 h-8 w-[calc(100%+1rem)] -translate-y-1/2 cursor-pointer appearance-none opacity-0 [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none"
            />
          </div>

          {/* Time */}
          <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--outline)' }}>
            {playing ? formatTime(currentTime) : formatTime(durationS)}
          </span>
        </div>
      </div>

      {playFailed && <p role="alert" className="px-4 pb-2 text-[13px]" style={{ color: 'var(--danger)' }}>Couldn&apos;t play the voice message. Try again.</p>}

      {/* Action buttons */}
      <div className="flex items-center gap-1 px-3 pb-2.5">
        <button
          type="button"
          onClick={() => {
            if (!clip) fetchClip();
            setShowTranscript(!showTranscript);
          }}
          aria-expanded={showTranscript}
          className="deft-btn deft-btn-sm deft-btn-ghost"
        >
          <FileText size={14} strokeWidth={1.5} />
          Transcript
          {showTranscript ? <ChevronUp size={14} strokeWidth={1.5} /> : <ChevronDown size={14} strokeWidth={1.5} />}
        </button>
      </div>

      {/* Transcript panel */}
      {showTranscript && (
        <div className="border-t px-4 py-3 max-h-[200px] overflow-y-auto"
          style={{ borderColor: 'var(--ghost-border)' }}>
          {loading ? (
            <div className="flex items-center gap-2 py-2">
              <Loader2 size={14} aria-hidden="true" className="animate-spin" style={{ color: 'var(--outline)' }} />
              <span className="text-[13px]" style={{ color: 'var(--outline)' }}>Loading transcript…</span>
            </div>
          ) : clip?.segments && clip.segments.length > 0 ? (
            <div className="space-y-2">
              {(clip.segments as { start: number; end: number; text: string }[]).map((seg, i) => (
                <div key={i} className="flex gap-2">
                  <button
                    type="button"
                    aria-label={`Play from ${formatTime(seg.start)}`}
                    className="deft-control deft-num min-w-9 flex-shrink-0 self-start rounded-[var(--radius-sm)] text-left text-[12px] leading-[18px] hover:underline"
                    style={{ color: 'var(--primary)' }}
                    onClick={() => { void play(seg.start); }}
                  >
                    {formatTime(seg.start)}
                  </button>
                  <span className="text-[13px] leading-[18px]" style={{ color: 'var(--on-surface-variant)' }}>
                    {seg.text}
                  </span>
                </div>
              ))}
            </div>
          ) : clip?.transcript ? (
            <p className="text-[13px] leading-[18px] whitespace-pre-wrap"
              style={{ color: 'var(--on-surface-variant)' }}>
              {clip.transcript}
            </p>
          ) : loadFailed ? (
            <ChatLoadError message="Could not load the transcript." onRetry={() => { void fetchClip(); }} />
          ) : (
            <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
              No transcript available.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
