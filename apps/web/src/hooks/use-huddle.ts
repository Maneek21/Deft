'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { getSocket } from '@/lib/socket';
import {
  applyHuddleUpdate,
  HUDDLE_RESPONSE_TIMEOUT_MS,
  huddleResponseTimeoutMessage,
  huddlesFromSnapshot,
  removeEndedHuddle,
  shouldCleanupEndedHuddle,
} from '@/lib/huddle-state';
import type {
  ActiveHuddleInfo,
  HuddleClientError,
  HuddleParticipant,
  HuddleSocketError,
  HuddleSummary,
} from '@/lib/huddle-types';
import { fetchHuddleIceServers, huddlePeerOptions, type HuddleIceServer } from '@/lib/huddle-ice';
import {
  callConnection,
  cameraErrorMessage,
  hasLiveVideo,
  HUDDLE_CAMERA_UNSUPPORTED,
  HUDDLE_VIDEO_TURNED_OFF,
  videoAllowed,
  videoLimitMessage,
  type CallConnection,
  type PeerLink,
  type PeerLinkStatus,
} from '@/lib/huddle-call';
import { api } from '@/lib/api';
import type SimplePeer from 'simple-peer';
import { callParts, loadCallParts } from '@/lib/call-parts';
import { PART_MISSING } from '@/lib/load-part';

type HuddleState = {
  active: boolean;
  huddleId: string | null;
  spaceId: string | null;
  participants: HuddleParticipant[];
  muted: boolean;
  duration: number;
  expanded: boolean;
  cameraOn: boolean;
  /** When this call was joined, and the clock the timer last read: the connecting timeout runs from these. */
  joinedAt: number | null;
  now: number;
};

const IDLE_STATE: HuddleState = {
  active: false,
  huddleId: null,
  spaceId: null,
  participants: [],
  muted: false,
  duration: 0,
  expanded: false,
  cameraOn: false,
  joinedAt: null,
  now: 0,
};

function errorName(err: unknown): string {
  if (err instanceof DOMException) return err.name;
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : '';
}

export type HuddleRing = {
  id: string;
  huddle_id: string;
  space_id: string;
  space_name: string;
  created_by_name: string;
  participants: HuddleParticipant[];
  received_at: number;
};

export function useHuddle(enabled: boolean, selfUserId: string | null = null) {
  const [state, setState] = useState<HuddleState>(IDLE_STATE);

  const [activeHuddles, setActiveHuddles] = useState<Map<string, ActiveHuddleInfo>>(new Map());
  const [pendingRings, setPendingRings] = useState<HuddleRing[]>([]);
  const [error, setError] = useState<HuddleClientError | null>(null);
  const [busy, setBusy] = useState(false);
  // Each other person's peer: trying, connected or failed (lib/huddle-call.ts turns this into the call's status).
  const [links, setLinks] = useState<Map<string, PeerLink>>(new Map());
  // Other people's streams, and a counter bumped when one of their tracks starts, stops, mutes or unmutes.
  const [remoteStreams, setRemoteStreams] = useState<Map<string, MediaStream>>(new Map());
  const [mediaVersion, setMediaVersion] = useState(0);
  // Your own camera, alone in a stream, for the self-view.
  const [localVideo, setLocalVideo] = useState<MediaStream | null>(null);

  // ═══ REFS — always-current values for use inside closures ═══
  const activeRef = useRef(false);
  const huddleIdRef = useRef<string | null>(null);
  const spaceIdRef = useRef<string | null>(null);
  const peersRef = useRef<Map<string, SimplePeer.Instance>>(new Map());
  const streamRef = useRef<MediaStream | null>(null);
  // This call's servers (lib/huddle-ice.ts), fetched once per call; null keeps simple-peer's defaults.
  const iceServersRef = useRef<HuddleIceServer[] | null>(null);
  const durationRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const responseTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const socketRef = useRef<ReturnType<typeof getSocket> | null>(null);
  const pendingRef = useRef<{ event: 'huddle:create' | 'huddle:join'; spaceId: string; huddleId?: string } | null>(null);
  const errorIdRef = useRef(0);
  // The camera track while it is on (it is also in streamRef's stream, so peers made later get it).
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const cameraBusyRef = useRef(false);
  const watchedRef = useRef(new WeakSet<object>());
  const participantCountRef = useRef(0);

  // Keep refs in sync with state
  useEffect(() => { activeRef.current = state.active; }, [state.active]);
  useEffect(() => { huddleIdRef.current = state.huddleId; }, [state.huddleId]);
  useEffect(() => { spaceIdRef.current = state.spaceId; }, [state.spaceId]);
  useEffect(() => { participantCountRef.current = state.participants.length; }, [state.participants.length]);

  // ═══ Duration timer (also the clock for the connecting timeout) ═══
  useEffect(() => {
    if (state.active) {
      durationRef.current = setInterval(() => {
        setState(prev => ({ ...prev, duration: prev.duration + 1, now: Date.now() }));
      }, 1000);
    } else {
      if (durationRef.current) clearInterval(durationRef.current);
    }
    return () => { if (durationRef.current) clearInterval(durationRef.current); };
  }, [state.active]);

  const setLink = useCallback((userId: string, status: PeerLinkStatus) => {
    setLinks(prev => {
      const next = new Map(prev);
      next.set(userId, { status, since: Date.now() });
      return next;
    });
  }, []);

  const bumpMedia = useCallback(() => setMediaVersion(v => v + 1), []);

  /** Watch another person's stream so their tile follows their camera going on and off. */
  const watchRemoteStream = useCallback((userId: string, remoteStream: MediaStream) => {
    const watchTrack = (track: MediaStreamTrack) => {
      if (watchedRef.current.has(track)) return;
      watchedRef.current.add(track);
      track.addEventListener('mute', bumpMedia);
      track.addEventListener('unmute', bumpMedia);
      track.addEventListener('ended', bumpMedia);
    };
    if (!watchedRef.current.has(remoteStream)) {
      watchedRef.current.add(remoteStream);
      remoteStream.addEventListener('addtrack', (event) => { watchTrack(event.track); bumpMedia(); });
      remoteStream.addEventListener('removetrack', bumpMedia);
    }
    remoteStream.getTracks().forEach(watchTrack);
    setRemoteStreams(prev => (prev.get(userId) === remoteStream ? prev : new Map(prev).set(userId, remoteStream)));
    bumpMedia();
  }, [bumpMedia]);

  const forgetRemote = useCallback((userId: string) => {
    setRemoteStreams(prev => {
      if (!prev.has(userId)) return prev;
      const next = new Map(prev);
      next.delete(userId);
      return next;
    });
    setLinks(prev => {
      if (!prev.has(userId)) return prev;
      const next = new Map(prev);
      next.delete(userId);
      return next;
    });
  }, []);

  // ═══ Create peer — uses refs to avoid stale closures ═══
  const createPeer = useCallback((targetUserId: string, initiator: boolean): SimplePeer.Instance => {
    setLink(targetUserId, 'connecting');
    // Fetched before the call was joined (startHuddle, joinHuddle).
    const { Peer } = callParts()!;
    const peer = new Peer({
      initiator,
      trickle: true,
      stream: streamRef.current || undefined,
      ...huddlePeerOptions(iceServersRef.current),
    });

    peer.on('signal', (signalData) => {
      // Use ref for always-current huddleId
      const hid = huddleIdRef.current;
      if (!hid) return;
      socketRef.current?.emit('huddle:signal', {
        huddle_id: hid,
        target_user_id: targetUserId,
        signal_data: signalData,
      });
    });

    peer.on('stream', (remoteStream) => {
      const audio = new Audio();
      audio.srcObject = remoteStream;
      audio.autoplay = true;
      audio.play().catch((err) => console.warn('Audio autoplay blocked:', err));
      (peer as any)._audioEl = audio;
      watchRemoteStream(targetUserId, remoteStream);
    });

    // A camera turned on later arrives as a new track on the same stream.
    peer.on('track', (_track: MediaStreamTrack, remoteStream: MediaStream) => {
      if (peersRef.current.get(targetUserId) !== peer) return;
      watchRemoteStream(targetUserId, remoteStream);
    });

    peer.on('connect', () => {
      if (peersRef.current.get(targetUserId) === peer) setLink(targetUserId, 'connected');
    });

    peer.on('error', (err) => {
      console.warn('Peer error:', err);
      if (peersRef.current.get(targetUserId) !== peer) return;
      peersRef.current.delete(targetUserId);
      setLink(targetUserId, 'failed');
    });

    peer.on('close', () => {
      const audioEl = (peer as any)._audioEl;
      if (audioEl) { audioEl.pause(); audioEl.srcObject = null; }
      // Only a peer that is still this person's: one replaced or removed on leave has nothing to report.
      if (peersRef.current.get(targetUserId) !== peer) return;
      peersRef.current.delete(targetUserId);
      // Closed without an error: give it the connecting window (they may be leaving), then it counts as failed.
      setLinks(prev => {
        if (prev.get(targetUserId)?.status === 'failed') return prev;
        const next = new Map(prev);
        next.set(targetUserId, { status: 'connecting', since: Date.now() });
        return next;
      });
    });

    peersRef.current.set(targetUserId, peer);
    return peer;
  }, [setLink, watchRemoteStream]); // Uses refs for all mutable call values

  const cleanup = useCallback(() => {
    const peers = [...peersRef.current.values()];
    peersRef.current.clear();
    for (const peer of peers) {
      const audioEl = (peer as any)._audioEl;
      if (audioEl) { audioEl.pause(); audioEl.srcObject = null; }
      peer.destroy();
    }
    iceServersRef.current = null;
    videoTrackRef.current?.stop();
    videoTrackRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    setLinks(new Map());
    setRemoteStreams(new Map());
    setLocalVideo(null);
  }, []);

  /** Stop sending your camera to everyone, stop the camera, and keep the call going on audio. */
  const turnCameraOff = useCallback(() => {
    const track = videoTrackRef.current;
    if (!track) return;
    videoTrackRef.current = null;
    const stream = streamRef.current;
    if (stream) {
      for (const peer of peersRef.current.values()) {
        try { peer.removeTrack(track, stream); } catch {}
      }
      stream.removeTrack(track);
    }
    track.stop();
    setLocalVideo(null);
    setState(prev => ({ ...prev, cameraOn: false }));
  }, []);

  const reportError = useCallback((
    source: HuddleClientError['source'],
    message: string,
    code?: string,
  ) => {
    errorIdRef.current += 1;
    setError({ id: errorIdRef.current, source, message, code });
  }, []);

  const clearError = useCallback(() => setError(null), []);

  const clearResponseWatchdog = useCallback(() => {
    if (responseTimerRef.current) {
      clearTimeout(responseTimerRef.current);
      responseTimerRef.current = undefined;
    }
  }, []);

  const resetLocalSession = useCallback(() => {
    activeRef.current = false;
    huddleIdRef.current = null;
    spaceIdRef.current = null;
    pendingRef.current = null;
    clearResponseWatchdog();
    setBusy(false);
    cleanup();
    setState(IDLE_STATE);
  }, [cleanup, clearResponseWatchdog]);

  const armResponseWatchdog = useCallback((pending: NonNullable<typeof pendingRef.current>) => {
    clearResponseWatchdog();
    responseTimerRef.current = setTimeout(() => {
      if (pendingRef.current !== pending) return;
      resetLocalSession();
      reportError('connection', huddleResponseTimeoutMessage(pending.event), 'RESPONSE_TIMEOUT');
    }, HUDDLE_RESPONSE_TIMEOUT_MS);
  }, [clearResponseWatchdog, reportError, resetLocalSession]);

  const acquireMicrophone = useCallback(async (): Promise<MediaStream | null> => {
    if (!navigator.mediaDevices?.getUserMedia) {
      reportError('microphone', 'Voice huddles are not supported by this browser.');
      return null;
    }

    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      const message = name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Microphone access is required to join a huddle. Allow access in your browser and try again.'
        : name === 'NotFoundError'
          ? 'No microphone was found. Connect one and try again.'
          : 'Deft could not access your microphone. Check your audio device and try again.';
      reportError('microphone', message, name || undefined);
      return null;
    }
  }, [reportError]);

  // ═══ Socket initialization + all event listeners ═══
  useEffect(() => {
    if (!enabled) return;
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    socketRef.current = getSocket(token);
    const socket = socketRef.current;

    const onJoined = (data: { huddle_id: string; space_id?: string; participants: HuddleParticipant[] }) => {
      const joinedSpaceId = data.space_id ?? pendingRef.current?.spaceId ?? spaceIdRef.current;
      if (!joinedSpaceId) {
        socket.emit('huddle:leave', { huddle_id: data.huddle_id });
        resetLocalSession();
        reportError('server', 'The huddle joined without a valid space. Please try again.', 'INVALID_STATE');
        return;
      }

      activeRef.current = true;
      huddleIdRef.current = data.huddle_id;
      spaceIdRef.current = joinedSpaceId;
      clearResponseWatchdog();
      pendingRef.current = null;
      setBusy(false);
      setError(null);
      participantCountRef.current = data.participants.length;
      setState(prev => ({
        ...prev,
        active: true,
        huddleId: data.huddle_id,
        spaceId: joinedSpaceId,
        participants: data.participants,
        duration: 0,
        joinedAt: Date.now(),
        now: Date.now(),
      }));
      setActiveHuddles(prev => applyHuddleUpdate(prev, {
        huddle_id: data.huddle_id,
        space_id: joinedSpaceId,
        participants: data.participants,
      }));
    };

    const onUserJoined = (data: { huddle_id: string; user_id: string; participants: HuddleParticipant[] }) => {
      if (huddleIdRef.current !== data.huddle_id) return;
      // Kept current here, not after the render: a camera being turned on right now reads it (toggleCamera).
      participantCountRef.current = data.participants.length;
      setState(prev => {
        if (prev.huddleId !== data.huddle_id) return prev;
        return { ...prev, participants: data.participants };
      });
      // Video is for calls of up to four: a fifth person turns your camera off before their peer is made.
      if (videoTrackRef.current && !videoAllowed(data.participants.length)) {
        turnCameraOff();
        reportError('camera', HUDDLE_VIDEO_TURNED_OFF);
      }
      if (streamRef.current) {
        createPeer(data.user_id, true);
      }
    };

    const onUserLeft = (data: { huddle_id: string; user_id: string; participants: HuddleParticipant[] }) => {
      if (huddleIdRef.current !== data.huddle_id) return;
      participantCountRef.current = data.participants.length;
      setState(prev => {
        if (prev.huddleId !== data.huddle_id) return prev;
        return { ...prev, participants: data.participants };
      });
      const peer = peersRef.current.get(data.user_id);
      // Forget the peer first, so its close event is not read as a failed connection.
      peersRef.current.delete(data.user_id);
      if (peer) peer.destroy();
      forgetRemote(data.user_id);
    };

    const onSignal = (data: { huddle_id: string; from_user_id: string; signal_data: any }) => {
      if (!activeRef.current || huddleIdRef.current !== data.huddle_id) return;
      let peer = peersRef.current.get(data.from_user_id);
      if (!peer) {
        peer = createPeer(data.from_user_id, false);
      }
      try { peer.signal(data.signal_data); } catch {}
    };

    const onMuteChanged = (data: { huddle_id?: string; user_id: string; muted: boolean }) => {
      if (data.huddle_id && data.huddle_id !== huddleIdRef.current) return;
      setState(prev => ({
        ...prev,
        participants: prev.participants.map(p =>
          p.user_id === data.user_id ? { ...p, muted: data.muted } : p
        ),
      }));
    };

    const onEnded = (data: { huddle_id: string; space_id?: string }) => {
      // Every client tracks room indicators, but only the matching active call owns our media.
      setActiveHuddles(prev => removeEndedHuddle(prev, data));
      setPendingRings(prev => prev.filter(r => r.huddle_id !== data.huddle_id));
      if (pendingRef.current?.huddleId === data.huddle_id) {
        resetLocalSession();
        reportError('state', 'The huddle ended before you could join it.');
        return;
      }
      if (shouldCleanupEndedHuddle(huddleIdRef.current, data.huddle_id)) {
        resetLocalSession();
      }
    };

    const onExists = (data: { huddle_id: string }) => {
      if (!pendingRef.current || activeRef.current) return;
      pendingRef.current = { ...pendingRef.current, event: 'huddle:join', huddleId: data.huddle_id };
      armResponseWatchdog(pendingRef.current);
      socket.emit('huddle:join', { huddle_id: data.huddle_id });
    };

    const onHuddleStarted = (data: { huddle_id: string; space_id: string; participants: HuddleParticipant[] }) => {
      setActiveHuddles(prev => applyHuddleUpdate(prev, data));
    };

    const onHuddleRing = (data: { huddle_id: string; space_id: string; space_name: string; created_by_name: string; participants: HuddleParticipant[] }) => {
      setActiveHuddles(prev => applyHuddleUpdate(prev, data));
      if (activeRef.current) return;
      setPendingRings(prev => prev.some(ring => ring.huddle_id === data.huddle_id)
        ? prev
        : [...prev, {
            id: `${data.huddle_id}-${Date.now()}`,
            ...data,
            received_at: Date.now(),
          }]);
    };

    const onHuddleUpdated = (data: { huddle_id: string; space_id?: string; participants: HuddleParticipant[] }) => {
      setActiveHuddles(prev => applyHuddleUpdate(prev, data));
    };

    const onHuddleSnapshot = (data: { huddles: HuddleSummary[] }) => {
      setActiveHuddles(previous => {
        const next = huddlesFromSnapshot(Array.isArray(data?.huddles) ? data.huddles : []);
        const activeSpaceId = spaceIdRef.current;
        const activeHuddleId = huddleIdRef.current;
        if (activeRef.current && activeSpaceId && activeHuddleId && !next.has(activeSpaceId)) {
          const current = previous.get(activeSpaceId);
          if (current?.huddle_id === activeHuddleId) next.set(activeSpaceId, current);
        }
        return next;
      });
    };

    const onHuddleError = (data: HuddleSocketError) => {
      reportError('server', data.message || 'The huddle request failed. Please try again.', data.code);
      if ((data.event === 'huddle:create' || data.event === 'huddle:join') && pendingRef.current) {
        resetLocalSession();
      }
      if (data.event === 'huddle:leave') {
        socket.emit('huddle:list', {});
      }
    };

    const requestHuddleSnapshot = () => socket.emit('huddle:list', {});

    const onSocketDisconnect = () => {
      if (!activeRef.current && !pendingRef.current) return;
      resetLocalSession();
      reportError('connection', 'The huddle disconnected. Reconnect and join again.');
    };

    socket.on('huddle:joined', onJoined);
    socket.on('huddle:user_joined', onUserJoined);
    socket.on('huddle:user_left', onUserLeft);
    socket.on('huddle:signal', onSignal);
    socket.on('huddle:mute_changed', onMuteChanged);
    socket.on('huddle:ended', onEnded);
    socket.on('huddle:exists', onExists);
    socket.on('huddle:started', onHuddleStarted);
    socket.on('huddle:updated', onHuddleUpdated);
    socket.on('huddle:ring', onHuddleRing);
    socket.on('huddle:snapshot', onHuddleSnapshot);
    socket.on('huddle:error', onHuddleError);
    socket.on('connect', requestHuddleSnapshot);
    socket.on('disconnect', onSocketDisconnect);

    if (socket.connected) requestHuddleSnapshot();

    return () => {
      socket.off('huddle:joined', onJoined);
      socket.off('huddle:user_joined', onUserJoined);
      socket.off('huddle:user_left', onUserLeft);
      socket.off('huddle:signal', onSignal);
      socket.off('huddle:mute_changed', onMuteChanged);
      socket.off('huddle:ended', onEnded);
      socket.off('huddle:exists', onExists);
      socket.off('huddle:started', onHuddleStarted);
      socket.off('huddle:updated', onHuddleUpdated);
      socket.off('huddle:ring', onHuddleRing);
      socket.off('huddle:snapshot', onHuddleSnapshot);
      socket.off('huddle:error', onHuddleError);
      socket.off('connect', requestHuddleSnapshot);
      socket.off('disconnect', onSocketDisconnect);
      clearResponseWatchdog();
      cleanup();
    };
  }, [armResponseWatchdog, clearResponseWatchdog, createPeer, cleanup, enabled, forgetRemote, reportError, resetLocalSession, turnCameraOff]);

  // A ringing call shows at once; what joining it needs is fetched while it rings.
  const ringing = pendingRings.length > 0;
  useEffect(() => {
    if (ringing) void loadCallParts().catch(() => {});
  }, [ringing]);

  // ═══ Actions ═══

  const startHuddle = useCallback(async (spaceId: string) => {
    if (!enabled) return;
    if (activeRef.current) {
      reportError(
        'state',
        spaceIdRef.current === spaceId
          ? 'You are already in this huddle.'
          : 'Leave your current huddle before starting another one.',
      );
      return;
    }
    if (pendingRef.current) {
      reportError('state', 'A huddle connection is already in progress.');
      return;
    }
    const socket = socketRef.current;
    if (!socket?.connected) {
      reportError('connection', 'Chat is reconnecting. Try starting the huddle again in a moment.');
      return;
    }

    const pending = { event: 'huddle:create' as const, spaceId };
    pendingRef.current = pending;
    setBusy(true);
    setError(null);
    const [stream, iceServers, parts] = await Promise.all([
      acquireMicrophone(), fetchHuddleIceServers((path) => api.get(path)), loadCallParts().catch(() => null),
    ]);
    if (!stream || !parts) {
      stream?.getTracks().forEach(track => track.stop());
      if (stream) reportError('connection', PART_MISSING);
      if (pendingRef.current === pending) pendingRef.current = null;
      setBusy(false);
      return;
    }
    if (pendingRef.current !== pending || !socket.connected) {
      stream.getTracks().forEach(track => track.stop());
      if (pendingRef.current === pending) {
        pendingRef.current = null;
        setBusy(false);
        reportError('connection', 'Chat disconnected before the huddle could start. Try again.');
      }
      return;
    }

    streamRef.current = stream;
    iceServersRef.current = iceServers;
    spaceIdRef.current = spaceId;
    setState(prev => ({ ...prev, spaceId }));
    setPendingRings(prev => prev.filter(r => r.space_id !== spaceId));
    armResponseWatchdog(pending);
    socket.emit('huddle:create', { space_id: spaceId });
  }, [acquireMicrophone, armResponseWatchdog, enabled, reportError]);

  const joinHuddle = useCallback(async (huddleId: string, spaceId: string) => {
    if (!enabled) return;
    if (activeRef.current) {
      if (huddleIdRef.current === huddleId) return;
      reportError('state', 'Leave your current huddle before joining another one.');
      return;
    }
    if (pendingRef.current) {
      reportError('state', 'A huddle connection is already in progress.');
      return;
    }
    const socket = socketRef.current;
    if (!socket?.connected) {
      reportError('connection', 'Chat is reconnecting. Try joining the huddle again in a moment.');
      return;
    }

    const pending = { event: 'huddle:join' as const, spaceId, huddleId };
    pendingRef.current = pending;
    setBusy(true);
    setError(null);
    const [stream, iceServers, parts] = await Promise.all([
      acquireMicrophone(), fetchHuddleIceServers((path) => api.get(path)), loadCallParts().catch(() => null),
    ]);
    if (!stream || !parts) {
      stream?.getTracks().forEach(track => track.stop());
      if (stream) reportError('connection', PART_MISSING);
      if (pendingRef.current === pending) pendingRef.current = null;
      setBusy(false);
      return;
    }
    if (pendingRef.current !== pending || !socket.connected) {
      stream.getTracks().forEach(track => track.stop());
      if (pendingRef.current === pending) {
        pendingRef.current = null;
        setBusy(false);
        reportError('connection', 'Chat disconnected before the huddle could join. Try again.');
      }
      return;
    }

    streamRef.current = stream;
    iceServersRef.current = iceServers;
    spaceIdRef.current = spaceId;
    setState(prev => ({ ...prev, spaceId }));
    setPendingRings(prev => prev.filter(r => r.space_id !== spaceId));
    armResponseWatchdog(pending);
    socket.emit('huddle:join', { huddle_id: huddleId });
  }, [acquireMicrophone, armResponseWatchdog, enabled, reportError]);

  const joinHuddleBySpace = useCallback(async (spaceId: string) => {
    if (!enabled) return;
    const info = activeHuddles.get(spaceId);
    let huddleId = info?.huddle_id;
    if (!huddleId) {
      const ring = pendingRings.find(r => r.space_id === spaceId);
      huddleId = ring?.huddle_id;
    }
    if (!huddleId) {
      reportError('state', 'This huddle is no longer available. Refreshing active huddles…');
      socketRef.current?.emit('huddle:list', {});
      return;
    }
    await joinHuddle(huddleId, spaceId);
  }, [activeHuddles, enabled, pendingRings, joinHuddle, reportError]);

  const leaveHuddle = useCallback(() => {
    const hid = huddleIdRef.current;
    if (hid) {
      socketRef.current?.emit('huddle:leave', { huddle_id: hid });
    }
    // Keep the room indicator. The server's space-aware update will preserve a
    // Join affordance when other participants remain, or remove an empty room.
    resetLocalSession();
  }, [resetLocalSession]);

  const toggleMute = useCallback(() => {
    if (streamRef.current) {
      const audioTrack = streamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        setState(prev => {
          const newMuted = !prev.muted;
          audioTrack.enabled = !newMuted;
          socketRef.current?.emit('huddle:mute', { huddle_id: huddleIdRef.current, muted: newMuted });
          return { ...prev, muted: newMuted };
        });
      }
    }
  }, []);

  const toggleCamera = useCallback(async () => {
    if (videoTrackRef.current) {
      turnCameraOff();
      return;
    }
    const stream = streamRef.current;
    if (!activeRef.current || !stream || cameraBusyRef.current) return;
    const people = participantCountRef.current;
    if (!videoAllowed(people)) {
      reportError('camera', videoLimitMessage(people));
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      reportError('camera', HUDDLE_CAMERA_UNSUPPORTED);
      return;
    }
    cameraBusyRef.current = true;
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } },
      });
      const track = camera.getVideoTracks()[0];
      if (!track) {
        camera.getTracks().forEach(t => t.stop());
        reportError('camera', cameraErrorMessage(''));
        return;
      }
      // The call ended or changed while the browser asked for the camera.
      if (streamRef.current !== stream || !activeRef.current) {
        camera.getTracks().forEach(t => t.stop());
        return;
      }
      // A fifth person may have joined while the browser asked: the limit is checked again before anything is sent.
      if (!videoAllowed(participantCountRef.current)) {
        camera.getTracks().forEach(t => t.stop());
        reportError('camera', videoLimitMessage(participantCountRef.current));
        return;
      }
      stream.addTrack(track);
      videoTrackRef.current = track;
      // A camera unplugged or taken away by the system ends the track: show the camera as off.
      track.addEventListener('ended', () => {
        if (videoTrackRef.current === track) turnCameraOff();
      });
      for (const peer of peersRef.current.values()) {
        try { peer.addTrack(track, stream); } catch {}
      }
      setLocalVideo(new MediaStream([track]));
      // Open the call so you see yourself.
      setState(prev => ({ ...prev, cameraOn: true, expanded: true }));
    } catch (err) {
      const name = errorName(err);
      reportError('camera', cameraErrorMessage(name), name || undefined);
    } finally {
      cameraBusyRef.current = false;
    }
  }, [reportError, turnCameraOff]);

  const toggleExpanded = useCallback(() => {
    setState(prev => ({ ...prev, expanded: !prev.expanded }));
  }, []);

  const dismissRing = useCallback((ringId: string) => {
    setPendingRings(prev => prev.filter(r => r.id !== ringId));
  }, []);

  const getStreams = useCallback(() => ({
    localStream: streamRef.current,
    peers: peersRef.current,
  }), []);

  // What the call shows in place of the timer, read from the peers and the timer's clock (not from render time).
  const connection: CallConnection = state.active && state.joinedAt !== null
    ? callConnection({ selfId: selfUserId, participants: state.participants, links, joinedAt: state.joinedAt, now: state.now })
    : 'connected';

  // Other people whose camera is on and playing. mediaVersion changes whenever one of their tracks does.
  const remoteVideos = useMemo(() => {
    const videos = new Map<string, MediaStream>();
    for (const [userId, remoteStream] of remoteStreams) {
      if (hasLiveVideo(remoteStream)) videos.set(userId, remoteStream);
    }
    return videos;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteStreams, mediaVersion]);

  return {
    ...state,
    connection,
    localVideo,
    remoteVideos,
    toggleCamera,
    busy,
    error,
    activeHuddles,
    pendingRings,
    startHuddle,
    joinHuddle,
    joinHuddleBySpace,
    leaveHuddle,
    toggleMute,
    toggleExpanded,
    dismissRing,
    clearError,
    getStreams,
  };
}
