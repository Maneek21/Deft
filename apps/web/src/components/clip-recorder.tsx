'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { X, Loader2, Send } from 'lucide-react';
import { api } from '@/lib/api';
import { useBottomDock } from '@/lib/bottom-dock';

type ClipRecorderProps = {
  spaceId: string;
  contextType: 'space' | 'task' | 'thread' | 'project';
  contextId: string;
  parentId?: string; // for thread replies
  onComplete?: (clipId: string, messageId: string) => void;
  onCancel?: () => void;
};

/** What to record in, best first. Chrome, Edge, Firefox and Safari 18.4 record webm; earlier Safari records mp4. */
const RECORDING_FORMATS = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];

/** The first format this browser records, or null when it can't record a voice message. */
function recordingFormat(): string | null {
  if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
  return RECORDING_FORMATS.find((format) => MediaRecorder.isTypeSupported(format)) ?? null;
}

/** `clip.webm`, `clip.mp4` or `clip.ogg`: the file is named after what is in it. */
function recordingFileName(type: string): string {
  return `clip.${/^audio\/(mp4|ogg)/.exec(type)?.[1] ?? 'webm'}`;
}

function cannotRecord(): string {
  // Browsers offer the microphone only to secure pages.
  if (!window.isSecureContext) return 'Voice messages need a secure address. Open this workspace with https.';
  return 'This browser can’t record voice messages. Update it, or use a recent Chrome, Edge, Firefox or Safari.';
}

function startFailure(err: unknown): string {
  switch (err instanceof DOMException ? err.name : '') {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access denied. Please allow microphone access in your browser settings.';
    case 'NotFoundError':
      return 'No microphone was found. Connect one and try again.';
    case 'NotReadableError':
      return 'Your microphone is in use by another app. Close that app and try again.';
    default:
      return 'Recording couldn’t start. Please try again.';
  }
}

export function ClipRecorder({ spaceId, contextType, contextId, parentId, onComplete, onCancel }: ClipRecorderProps) {
  const [state, setState] = useState<'starting' | 'recording' | 'uploading' | 'error' | 'idle'>('starting');
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number>(undefined);
  const startedRef = useRef(false);
  // The recorder's stop handler is set once, on the first render, so it reads
  // these refs, never that render's state: its `duration` would still be 0.
  const startedAtRef = useRef(0);
  // Seconds to send, set only by Send (or the time limit). Cancel and leaving the
  // chat also end the recorder, by stopping the microphone; those send nothing.
  const sendSecondsRef = useRef<number | null>(null);
  const uploadClipRef = useRef<(blob: Blob, seconds: number) => void>(() => undefined);
  // Recording starts on mount, so a clip goes to the chat, task or thread it was
  // recorded in, even if the props change before Send.
  const targetRef = useRef({ spaceId, contextType, contextId, parentId });
  // Set once this recorder is closed (Cancel or unmount), so a microphone that
  // is granted only after that is released at once and nothing is recorded.
  const closedRef = useRef(false);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const MAX_DURATION = 300; // 5 minutes

  const cleanup = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    mediaRecorderRef.current = null;
    analyserRef.current = null;
    void audioCtxRef.current?.close().catch(() => undefined);
    audioCtxRef.current = null;
  }, []);

  useEffect(() => {
    // Set again on mount: React's development double mount runs the cleanup once in between.
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      cleanup();
    };
  }, [cleanup]);

  const startRecording = useCallback(async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    setError(null);

    const mimeType = recordingFormat();
    if (!mimeType) {
      // Found out before the microphone is asked for: there is nothing to allow.
      setError(cannotRecord());
      setState('error');
      startedRef.current = false;
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (closedRef.current) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      streamRef.current = stream;

      // Set up audio analysis for level meter
      const audioCtx = new AudioContext();
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyserRef.current = analyser;

      // Begin capturing immediately — no countdown.
      beginCapture(stream, mimeType);
    } catch (err) {
      // The microphone may already be on: turn it off.
      cleanup();
      setError(startFailure(err));
      setState('error');
      startedRef.current = false;
    }
  }, [cleanup]);

  const beginCapture = useCallback((stream: MediaStream, mimeType: string) => {
    chunksRef.current = [];
    startedAtRef.current = Date.now();
    sendSecondsRef.current = null;
    setState('recording');
    setDuration(0);

    const recorder = new MediaRecorder(stream, { mimeType });
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      // Cancel, or the recorder closed: nothing is sent.
      if (closedRef.current) return;
      // The browser stopped recording by itself (the microphone went away):
      // send what was recorded, as Send would.
      if (sendSecondsRef.current === null) stopRecording();
      const seconds = sendSecondsRef.current ?? 1;
      const blob = new Blob(chunksRef.current, { type: mimeType });
      uploadClipRef.current(blob, seconds);
    };

    recorder.start(1000); // collect data every 1s

    // Duration timer
    timerRef.current = setInterval(() => {
      setDuration(prev => {
        if (prev >= MAX_DURATION - 1) {
          stopRecording();
          return prev;
        }
        return prev + 1;
      });
    }, 1000);

    // Audio level visualization
    const updateLevel = () => {
      if (!analyserRef.current) return;
      const data = new Uint8Array(analyserRef.current.frequencyBinCount);
      analyserRef.current.getByteFrequencyData(data);
      const avg = data.reduce((sum, v) => sum + v, 0) / data.length;
      setAudioLevel(avg / 255);
      animFrameRef.current = requestAnimationFrame(updateLevel);
    };
    updateLevel();
  }, []);

  const stopRecording = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);

    // Whole seconds, as the recording timer counts them: 3.6 s shows 0:03 on
    // the bar and on the sent message.
    const elapsed = Math.floor((Date.now() - startedAtRef.current) / 1000);
    sendSecondsRef.current = Math.min(MAX_DURATION, Math.max(1, elapsed));

    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
    }

    setState('uploading');
  }, []);

  const uploadClip = useCallback(async (blob: Blob, seconds: number) => {
    try {
      const formData = new FormData();
      formData.append('file', blob, recordingFileName(blob.type));
      const target = targetRef.current;
      formData.append('context_type', target.contextType);
      formData.append('context_id', target.contextId);
      formData.append('space_id', target.spaceId);
      formData.append('duration', String(seconds));
      if (target.parentId) formData.append('parent_id', target.parentId);

      const token = localStorage.getItem('deft-access-token');
      const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

      const res = await fetch(`${apiUrl}/api/clips`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Upload failed' }));
        throw new Error(err.error || 'Upload failed');
      }

      const data = await res.json();
      cleanup();
      setState('idle');
      onComplete?.(data.id, data.message_id);
    } catch (err) {
      setError((err as Error).message);
      setState('error');
      cleanup();
    }
  }, [cleanup, onComplete]);

  useEffect(() => {
    uploadClipRef.current = uploadClip;
  }, [uploadClip]);

  const cancel = useCallback(() => {
    closedRef.current = true;
    cleanup();
    setDuration(0);
    onCancel?.();
  }, [cleanup, onCancel]);

  // Auto-start when this component mounts. WhatsApp/iMessage start recording
  // immediately on tap — no countdown delay. The pre-existing countdown was
  // disruptive friction every time a user wanted to send a voice message.
  useEffect(() => {
    startRecording();
  }, [startRecording]);

  const barRef = useRef<HTMLDivElement>(null);
  useBottomDock(barRef);

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toString().padStart(2, '0')}`;
  };

  // In place of the message box, so notices stand above it as they do above the box.
  let bar;
  if (state === 'error' && error) {
    bar = (
      <div role="alert" className="flex items-center gap-2 rounded-[var(--radius-md)] px-3 py-1.5 text-[13px]"
        style={{ background: 'var(--danger-subtle)', color: 'var(--danger)' }}>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
        <button type="button" onClick={cancel} className="deft-icon-button flex-shrink-0" aria-label="Dismiss" style={{ color: 'inherit' }}>
          <X size={16} strokeWidth={1.5} />
        </button>
      </div>
    );
  } else if (state === 'recording' || state === 'starting') {
    // Recording — composer area becomes the recording bar.
    // Single Send action stops + uploads + posts (was previously Stop, then auto-upload).
    bar = (
      <div className="flex items-center gap-2 rounded-[18px] border px-2 py-1.5"
        style={{ background: 'var(--surface-container)', borderColor: 'var(--input-border)', boxShadow: 'var(--shadow-card)' }}>
        {/* Cancel — leftmost, easy to reach */}
        <button type="button" onClick={cancel} aria-label="Cancel recording" className="deft-icon-button min-h-11 min-w-11 flex-shrink-0">
          <X size={18} strokeWidth={1.5} />
        </button>

        <span aria-hidden="true" className="h-2.5 w-2.5 flex-shrink-0 animate-pulse rounded-full motion-reduce:animate-none" style={{ background: 'var(--status-red)' }} />

        {/* Timer + level meter, fills middle */}
        <span className="deft-num flex-shrink-0 text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>
          {formatTime(duration)}
        </span>
        <div aria-hidden="true" className="flex h-5 min-w-0 flex-1 items-end gap-[2px] overflow-hidden">
          {Array.from({ length: 12 }).map((_, i) => {
            const threshold = (i + 1) / 13;
            const active = audioLevel > threshold;
            return (
              <div key={i} className="w-[3px] flex-shrink-0 rounded-full transition-all duration-75"
                style={{
                  height: active ? `${6 + (i * 1.4)}px` : '3px',
                  background: active ? 'var(--status-red)' : 'var(--outline-variant)',
                }} />
            );
          })}
        </div>

        {/* Max duration warning */}
        {duration >= MAX_DURATION - 30 && (
          <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--status-amber)' }}>
            {formatTime(MAX_DURATION - duration)} left
          </span>
        )}

        {/* Send — rightmost, primary action. Single tap stops + uploads + posts. */}
        <button type="button" onClick={stopRecording} aria-label="Send voice message" disabled={state === 'starting'}
          className="deft-btn deft-btn-primary min-h-11 min-w-11 flex-shrink-0 !px-0">
          <Send size={18} strokeWidth={1.5} />
        </button>
      </div>
    );
  } else {
    bar = (
      <div role="status" className="flex min-h-11 items-center gap-3 rounded-[18px] border px-4 py-2"
        style={{ background: 'var(--surface-container)', borderColor: 'var(--input-border)', boxShadow: 'var(--shadow-card)' }}>
        <Loader2 size={16} aria-hidden="true" className="animate-spin" style={{ color: 'var(--on-surface-variant)' }} />
        <span className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Sending voice message…
        </span>
      </div>
    );
  }
  return <div ref={barRef} className="flex-shrink-0">{bar}</div>;
}
