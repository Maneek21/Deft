'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Tracks audio levels for local + remote streams.
 * Returns a Map<userId, boolean> indicating who is currently speaking.
 */
export function useAudioLevels(
  localStream: MediaStream | null,
  localUserId: string | null,
  remoteStreams: Map<string, MediaStream>,
) {
  const [speakingMap, setSpeakingMap] = useState<Map<string, boolean>>(new Map());
  const publishedRef = useRef<Map<string, boolean>>(new Map());
  const ctxRef = useRef<AudioContext | null>(null);
  const analysersRef = useRef<Map<string, { analyser: AnalyserNode; source: MediaStreamAudioSourceNode; stream: MediaStream }>>(new Map());
  const frameRef = useRef<number>(0);
  const frameCountRef = useRef(0);
  const consecutiveRef = useRef<Map<string, number>>(new Map());

  const teardown = useCallback(() => {
    for (const { source } of analysersRef.current.values()) {
      try { source.disconnect(); } catch {}
    }
    analysersRef.current.clear();
    consecutiveRef.current.clear();
    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      ctx.close().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const active = new Map<string, MediaStream>();
    if (localStream && localUserId) {
      active.set(localUserId, localStream);
    }
    for (const [userId, stream] of remoteStreams) {
      if (!active.has(userId)) active.set(userId, stream);
    }

    // No streams left: drop analysers, close AudioContext, and clear any speaking flags.
    if (active.size === 0) {
      teardown();
      if (publishedRef.current.size > 0) {
        const empty = new Map<string, boolean>();
        publishedRef.current = empty;
        setSpeakingMap(empty);
      }
      return;
    }

    // Disconnect and forget entries whose person left or whose stream was replaced.
    let dropped = false;
    const pruned = new Map(publishedRef.current);
    for (const [userId, entry] of analysersRef.current) {
      if (active.get(userId) !== entry.stream) {
        try { entry.source.disconnect(); } catch {}
        analysersRef.current.delete(userId);
        consecutiveRef.current.delete(userId);
        if (pruned.delete(userId)) dropped = true;
      }
    }
    if (dropped) {
      publishedRef.current = pruned;
      setSpeakingMap(pruned);
    }

    if (ctxRef.current?.state === 'closed') {
      teardown();
    }
    if (!ctxRef.current) {
      try {
        ctxRef.current = new AudioContext();
      } catch {
        return;
      }
    }
    const ctx = ctxRef.current;

    // Attach analysers for streams that do not have one yet.
    for (const [userId, stream] of active) {
      if (analysersRef.current.has(userId)) continue;
      try {
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        // Don't connect to destination (we don't want to hear ourselves)
        analysersRef.current.set(userId, { analyser, source, stream });
      } catch {}
    }

    // Animation loop (throttled to ~15fps)
    const dataArray = new Uint8Array(128);
    let running = true;

    const tick = () => {
      if (!running) return;
      frameCountRef.current++;

      // Only process every 4th frame (~15fps at 60fps)
      if (frameCountRef.current % 4 === 0) {
        let changed = false;
        const newMap = new Map(publishedRef.current);

        for (const [userId, { analyser }] of analysersRef.current) {
          analyser.getByteTimeDomainData(dataArray);

          // Compute RMS
          let sum = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const val = (dataArray[i]! - 128) / 128;
            sum += val * val;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          const isSpeaking = rms > 0.05;

          // Debounce: need 3 consecutive frames above threshold
          const count = consecutiveRef.current.get(userId) || 0;
          if (isSpeaking) {
            consecutiveRef.current.set(userId, Math.min(count + 1, 5));
          } else {
            consecutiveRef.current.set(userId, Math.max(count - 1, 0));
          }

          const wasSpeaking = newMap.get(userId) || false;
          const nowSpeaking = (consecutiveRef.current.get(userId) || 0) >= 3;

          if (wasSpeaking !== nowSpeaking) {
            newMap.set(userId, nowSpeaking);
            changed = true;
          }
        }

        if (changed) {
          publishedRef.current = newMap;
          setSpeakingMap(newMap);
        }
      }

      frameRef.current = requestAnimationFrame(tick);
    };

    frameRef.current = requestAnimationFrame(tick);

    return () => {
      running = false;
      cancelAnimationFrame(frameRef.current);
    };
  }, [localStream, localUserId, remoteStreams, teardown]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      teardown();
      publishedRef.current = new Map();
    };
  }, [teardown]);

  return speakingMap;
}
