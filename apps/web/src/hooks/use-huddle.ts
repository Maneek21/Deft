'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { signOutWaits } from '@/lib/address-app-leave';
import { getSocket } from '@/lib/socket';
import {
  applyHuddleUpdate,
  HUDDLE_RESPONSE_TIMEOUT_MS,
  huddleResponseTimeoutMessage,
  huddlesFromSnapshot,
  removeEndedHuddle,
  shouldCleanupEndedHuddle,
  withoutRoom,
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
  SCREEN_END_UNKNOWN,
  SCREEN_FAILED,
  SCREEN_NO_PICTURE,
  SCREEN_TURNED_OFF,
  screenErrorMessage,
  videoAllowed,
  videoLimitMessage,
  type CallConnection,
  type PeerLink,
  type PeerLinkStatus,
} from '@/lib/huddle-call';
import {
  outgoingMedia,
  parsePictureMessage,
  pictureFits,
  pictureMessage,
  type OutgoingMedia,
  type PictureKind,
} from '@/lib/huddle-picture';
import { api } from '@/lib/api';
import { onSpaceAccessLost } from '@/lib/space-access';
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
  /** Whose picture is their screen, as the server says. Never read from the picture itself. */
  screenSharer: string | null;
  /** Your own screen is being sent to the others. */
  sharingScreen: boolean;
  /** You stopped, and the server has not confirmed it yet: the camera waits. */
  screenEnding: boolean;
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
  screenSharer: null,
  sharingScreen: false,
  screenEnding: false,
  joinedAt: null,
  now: 0,
};

function errorName(err: unknown): string {
  if (err instanceof DOMException) return err.name;
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : '';
}

const SCREEN_ANSWER_TIMEOUT_MS = 5_000;
/** How long the first pictures of a camera or a screen may take behind the word that says which of the two it is. */
const PICTURE_CHANGE_MS = 500;
/** How long a lost connection waits before it is made again: the person may just be leaving. */
const REMAKE_AFTER_MS = 1_000;
type ScreenAnswer = { ok: true } | { error: string; code: string };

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
  // What each person says their picture is (lib/huddle-picture.ts); nothing from a page that doesn't say it.
  const [pictures, setPictures] = useState<Map<string, PictureKind>>(new Map());
  // Your own camera, alone in a stream, for the self-view.
  const [localVideo, setLocalVideo] = useState<MediaStream | null>(null);

  // ═══ REFS — always-current values for use inside closures ═══
  const activeRef = useRef(false);
  const huddleIdRef = useRef<string | null>(null);
  const spaceIdRef = useRef<string | null>(null);
  const peersRef = useRef<Map<string, SimplePeer.Instance>>(new Map());
  const streamRef = useRef<MediaStream | null>(null);
  // What the connections are made with, and what each of them was last given and told.
  const outgoingRef = useRef<OutgoingMedia | null>(null);
  const sentRef = useRef(new WeakMap<object, { track?: MediaStreamTrack | null; kind?: PictureKind }>());
  // Each person's current connection, by the id its first side gave it, and who has had one made again.
  const connectionsRef = useRef<Map<string, { id: string | null; initiator: boolean }>>(new Map());
  const remadeRef = useRef<Set<string>>(new Set());
  const remakeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const rosterRef = useRef<Set<string>>(new Set());
  // This call's servers (lib/huddle-ice.ts), fetched once per call; null keeps simple-peer's defaults.
  const iceServersRef = useRef<HuddleIceServer[] | null>(null);
  const durationRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const responseTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const socketRef = useRef<ReturnType<typeof getSocket> | null>(null);
  const pendingRef = useRef<{ event: 'huddle:create' | 'huddle:join'; spaceId: string; huddleId?: string } | null>(null);
  const errorIdRef = useRef(0);
  // The camera track while it is on.
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  // Held by one press at a time. A new call starts with both free, and an old press lets go of its own only.
  const cameraBusyRef = useRef<object | null>(null);
  const screenBusyRef = useRef<object | null>(null);
  // The screen track while it is shared. It is sent in place of the camera, which waits, dark.
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  // The call may take your picture for a screen: while the server is asked, and until it confirms the end.
  const askingScreenRef = useRef(false);
  const screenEndOpenRef = useRef(false);
  const sharerRef = useRef<string | null>(null);
  const selfUserIdRef = useRef(selfUserId);
  const watchedRef = useRef(new WeakSet<object>());
  const participantCountRef = useRef(0);

  // Keep refs in sync with state
  useEffect(() => { activeRef.current = state.active; }, [state.active]);
  useEffect(() => { huddleIdRef.current = state.huddleId; }, [state.huddleId]);
  useEffect(() => { spaceIdRef.current = state.spaceId; }, [state.spaceId]);
  useEffect(() => { selfUserIdRef.current = selfUserId; }, [selfUserId]);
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

  /** Gives one person your picture as it is now, and says what it is. The place it takes was there from the start. */
  const sendPicture = useCallback((peer: SimplePeer.Instance) => {
    const outgoing = outgoingRef.current;
    if (!outgoing) return;
    const screen = screenTrackRef.current;
    const camera = videoTrackRef.current;
    const kind: PictureKind = screen ? 'screen' : camera?.enabled ? 'camera' : 'none';
    const sent = sentRef.current.get(peer) ?? {};
    sentRef.current.set(peer, sent);
    // Black after a picture, nothing before the first one. Until it is connected the empty place stays as it is:
    // a page that made the connection without a place for a picture is then asked for one.
    const track = screen ?? camera ?? (sent.track ? outgoing.place : null);
    try {
      if (track !== sent.track && (track || peer.connected)) {
        // simple-peer hands null on to the browser; its types leave that out.
        peer.replaceTrack(outgoing.place, track as MediaStreamTrack, outgoing.stream);
        sent.track = track;
        if (track === outgoing.place) outgoing.clear();
      }
      if (kind !== sent.kind && peer.connected) {
        peer.send(pictureMessage(kind));
        sent.kind = kind;
      }
    } catch {}
  }, []);

  /** Gives everyone your picture. The camera is dark while the call may take it for a screen. */
  const showPicture = useCallback(() => {
    const camera = videoTrackRef.current;
    if (camera) {
      camera.enabled = !screenTrackRef.current && !askingScreenRef.current && !screenEndOpenRef.current
        && (sharerRef.current === null || sharerRef.current !== selfUserIdRef.current);
    }
    for (const peer of peersRef.current.values()) sendPicture(peer);
  }, [sendPicture]);

  /** Who shares, as the server says. Once that isn't you, your camera may be seen again. */
  const heardSharer = useCallback((userId: string | null) => {
    sharerRef.current = userId;
    if (userId !== selfUserIdRef.current) screenEndOpenRef.current = false;
    showPicture();
  }, [showPicture]);

  const dropPeer = useCallback((userId: string) => {
    clearTimeout(remakeTimersRef.current.get(userId));
    remakeTimersRef.current.delete(userId);
    const peer = peersRef.current.get(userId);
    // Forget the peer first, so its close event is not read as a failed connection.
    peersRef.current.delete(userId);
    peer?.destroy();
    setPictures(prev => {
      if (!prev.has(userId)) return prev;
      const next = new Map(prev);
      next.delete(userId);
      return next;
    });
  }, []);

  const createPeerRef = useRef<((userId: string, initiator: boolean) => SimplePeer.Instance) | null>(null);

  // ═══ Create peer — uses refs to avoid stale closures ═══
  // `connection` names it in every signal, so one for a connection that is gone is not mistaken for this one.
  // Null when the other page, an older one, gives no name.
  const createPeer = useCallback((
    targetUserId: string, initiator: boolean, connection: string | null = crypto.randomUUID(),
  ): SimplePeer.Instance => {
    dropPeer(targetUserId);
    connectionsRef.current.set(targetUserId, { id: connection, initiator });
    if (streamRef.current) outgoingRef.current ??= outgoingMedia(streamRef.current);
    setLink(targetUserId, 'connecting');
    // Fetched before the call was joined (startHuddle, joinHuddle).
    const { Peer } = callParts()!;
    const peer = new Peer({
      initiator,
      trickle: true,
      stream: outgoingRef.current?.stream,
      ...huddlePeerOptions(iceServersRef.current),
    });

    const signal = (signalData: object) => {
      // Use ref for always-current huddleId
      const hid = huddleIdRef.current;
      if (!hid) return;
      socketRef.current?.emit('huddle:signal', {
        huddle_id: hid,
        target_user_id: targetUserId,
        signal_data: connection ? { ...signalData, connection } : signalData,
      });
    };
    peer.on('signal', signal);

    /** The connection is gone while both are still in the call: the side that made it makes it again, once. */
    const lost = () => {
      if (remadeRef.current.has(targetUserId) || !connection) return false;
      clearTimeout(remakeTimersRef.current.get(targetUserId));
      remakeTimersRef.current.set(targetUserId, setTimeout(() => {
        remakeTimersRef.current.delete(targetUserId);
        if (!activeRef.current || !rosterRef.current.has(targetUserId) || peersRef.current.has(targetUserId)) return;
        if (initiator) {
          remadeRef.current.add(targetUserId);
          createPeerRef.current?.(targetUserId, true);
        } else {
          // `renegotiate` is what an older page understands of it.
          signal({ type: 'renegotiate', renegotiate: true, again: true });
        }
      }, REMAKE_AFTER_MS));
      return true;
    };

    peer.on('stream', (remoteStream) => {
      if (peersRef.current.get(targetUserId) !== peer) return;
      // Keep one player per peer. A separate camera stream must not displace their microphone.
      const audio: HTMLAudioElement = (peer as any)._audioEl ??= new Audio();
      if (audio.srcObject !== remoteStream && (!audio.srcObject || remoteStream.getAudioTracks().length > 0)) {
        audio.srcObject = remoteStream;
        audio.autoplay = true;
        audio.play().catch((err) => console.warn('Audio autoplay blocked:', err));
      }
      watchRemoteStream(targetUserId, remoteStream);
    });

    let hadPicture = false;
    let pictureTimer: ReturnType<typeof setTimeout> | undefined;
    const showKind = (kind: PictureKind) => {
      if (peersRef.current.get(targetUserId) === peer) setPictures(prev => new Map(prev).set(targetUserId, kind));
    };
    peer.on('data', (data) => {
      const kind = parsePictureMessage(data);
      if (!kind) return;
      clearTimeout(pictureTimer);
      // The last pictures of what was there before may still be on their way.
      const change = kind !== 'none' && hadPicture;
      showKind(change ? 'none' : kind);
      if (change) pictureTimer = setTimeout(() => showKind(kind), PICTURE_CHANGE_MS);
      if (kind !== 'none') hadPicture = true;
    });

    // From an older page a camera turned on later arrives as a new track on the same stream.
    peer.on('track', (_track: MediaStreamTrack, remoteStream: MediaStream) => {
      if (peersRef.current.get(targetUserId) !== peer) return;
      watchRemoteStream(targetUserId, remoteStream);
    });

    peer.on('connect', () => {
      if (peersRef.current.get(targetUserId) !== peer) return;
      setLink(targetUserId, 'connected');
      sendPicture(peer);
    });

    peer.on('error', (err) => {
      console.warn('Peer error:', err);
      if (peersRef.current.get(targetUserId) !== peer) return;
      peersRef.current.delete(targetUserId);
      setLink(targetUserId, lost() ? 'connecting' : 'failed');
    });

    peer.on('close', () => {
      const audioEl = (peer as any)._audioEl;
      if (audioEl) { audioEl.pause(); audioEl.srcObject = null; }
      // Only a peer that is still this person's: one replaced or removed on leave has nothing to report.
      if (peersRef.current.get(targetUserId) !== peer) return;
      peersRef.current.delete(targetUserId);
      lost();
      // Closed without an error: give it the connecting window (they may be leaving), then it counts as failed.
      setLinks(prev => {
        if (prev.get(targetUserId)?.status === 'failed') return prev;
        const next = new Map(prev);
        next.set(targetUserId, { status: 'connecting', since: Date.now() });
        return next;
      });
    });

    peersRef.current.set(targetUserId, peer);
    sendPicture(peer);
    return peer;
  }, [dropPeer, sendPicture, setLink, watchRemoteStream]); // Uses refs for all mutable call values
  useEffect(() => { createPeerRef.current = createPeer; }, [createPeer]);

  const cleanup = useCallback(() => {
    const peers = [...peersRef.current.values()];
    peersRef.current.clear();
    for (const peer of peers) {
      const audioEl = (peer as any)._audioEl;
      if (audioEl) { audioEl.pause(); audioEl.srcObject = null; }
      peer.destroy();
    }
    for (const timer of remakeTimersRef.current.values()) clearTimeout(timer);
    remakeTimersRef.current.clear();
    connectionsRef.current.clear();
    remadeRef.current.clear();
    rosterRef.current = new Set();
    outgoingRef.current?.place.stop();
    outgoingRef.current = null;
    cameraBusyRef.current = null;
    screenBusyRef.current = null;
    askingScreenRef.current = false;
    screenEndOpenRef.current = false;
    sharerRef.current = null;
    iceServersRef.current = null;
    videoTrackRef.current?.stop();
    videoTrackRef.current = null;
    screenTrackRef.current?.stop();
    screenTrackRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    setLinks(new Map());
    setRemoteStreams(new Map());
    setPictures(new Map());
    setLocalVideo(null);
  }, []);

  /** Stop sending your camera to everyone, stop the camera, and keep the call going on audio. */
  const turnCameraOff = useCallback(() => {
    const track = videoTrackRef.current;
    if (!track) return;
    videoTrackRef.current = null;
    showPicture();
    track.stop();
    setLocalVideo(null);
    setState(prev => ({ ...prev, cameraOn: false }));
  }, [showPicture]);

  /** Asks the server to start or stop your screen share. Null when it does not answer. */
  const askScreen = useCallback((huddleId: string, sharing: boolean) => new Promise<ScreenAnswer | null>((resolve) => {
    const socket = socketRef.current;
    if (!socket) { resolve(null); return; }
    socket.timeout(SCREEN_ANSWER_TIMEOUT_MS).emit('huddle:screen', { huddle_id: huddleId, sharing },
      (err: Error | null, answer?: ScreenAnswer) => resolve(err ? null : answer ?? null));
  }), []);

  const reportError = useCallback((
    source: HuddleClientError['source'],
    message: string,
    code?: string,
  ) => {
    errorIdRef.current += 1;
    setError({ id: errorIdRef.current, source, message, code });
  }, []);

  /** Asks the server to confirm that you stopped, twice at most. Until it does, nobody is sent your camera. */
  const confirmScreenEnd = useCallback(async (): Promise<boolean> => {
    const stream = streamRef.current;
    const huddleId = huddleIdRef.current;
    if (!stream || !huddleId) return false;
    const mine = {};
    screenBusyRef.current = mine;
    setState(prev => ({ ...prev, screenEnding: true }));
    for (let tries = 0; tries < 2 && screenEndOpenRef.current; tries++) {
      const answer = await askScreen(huddleId, false);
      // Another call has begun, or none: what is there now is not this one's.
      if (streamRef.current !== stream) return false;
      if (answer) heardSharer(sharerRef.current === selfUserIdRef.current ? null : sharerRef.current);
    }
    if (screenBusyRef.current === mine) screenBusyRef.current = null;
    setState(prev => ({ ...prev, screenEnding: false }));
    if (screenEndOpenRef.current) reportError('screen', SCREEN_END_UNKNOWN);
    return !screenEndOpenRef.current;
  }, [askScreen, heardSharer, reportError]);

  /** Stops sharing your screen. The camera takes its place again if it was on, once the call knows it is a camera. */
  const endScreen = useCallback(async (tellServer: boolean) => {
    const screen = screenTrackRef.current;
    if (!screen) return;
    screenTrackRef.current = null;
    if (tellServer) screenEndOpenRef.current = true;
    showPicture();
    screen.stop();
    setState(prev => ({
      ...prev, sharingScreen: false, screenSharer: prev.screenSharer === selfUserIdRef.current ? null : prev.screenSharer,
    }));
    if (tellServer) await confirmScreenEnd();
  }, [confirmScreenEnd, showPicture]);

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

    const onJoined = (data: { huddle_id: string; space_id?: string; participants: HuddleParticipant[]; screen_sharer?: string | null }) => {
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
      rosterRef.current = new Set(data.participants.map(p => p.user_id));
      heardSharer(data.screen_sharer ?? null);
      setState(prev => ({
        ...prev,
        active: true,
        huddleId: data.huddle_id,
        spaceId: joinedSpaceId,
        participants: data.participants,
        screenSharer: data.screen_sharer ?? null,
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

    const onUserJoined = (data: { huddle_id: string; user_id: string; participants: HuddleParticipant[]; screen_sharer?: string | null }) => {
      if (huddleIdRef.current !== data.huddle_id) return;
      // Kept current here, not after the render: a camera being turned on right now reads it (toggleCamera).
      participantCountRef.current = data.participants.length;
      rosterRef.current = new Set(data.participants.map(p => p.user_id));
      heardSharer(data.screen_sharer ?? null);
      setState(prev => {
        if (prev.huddleId !== data.huddle_id) return prev;
        return { ...prev, participants: data.participants, screenSharer: data.screen_sharer ?? null };
      });
      // Video is for calls of up to four: a fifth person turns your camera off before their peer is made.
      // The server has ended a shared screen for the same reason.
      if ((videoTrackRef.current || screenTrackRef.current) && !videoAllowed(data.participants.length)) {
        const screen = screenTrackRef.current !== null;
        turnCameraOff();
        void endScreen(false);
        if (screen) reportError('screen', SCREEN_TURNED_OFF);
        else reportError('camera', HUDDLE_VIDEO_TURNED_OFF);
      }
      if (streamRef.current) {
        remadeRef.current.delete(data.user_id);
        createPeer(data.user_id, true);
      }
    };

    const onUserLeft = (data: { huddle_id: string; user_id: string; participants: HuddleParticipant[]; screen_sharer?: string | null }) => {
      if (huddleIdRef.current !== data.huddle_id) return;
      participantCountRef.current = data.participants.length;
      rosterRef.current = new Set(data.participants.map(p => p.user_id));
      heardSharer(data.screen_sharer ?? null);
      setState(prev => {
        if (prev.huddleId !== data.huddle_id) return prev;
        return { ...prev, participants: data.participants, screenSharer: data.screen_sharer ?? null };
      });
      dropPeer(data.user_id);
      connectionsRef.current.delete(data.user_id);
      remadeRef.current.delete(data.user_id);
      forgetRemote(data.user_id);
    };

    const onSignal = (data: { huddle_id: string; from_user_id: string; signal_data: any }) => {
      if (!activeRef.current || huddleIdRef.current !== data.huddle_id) return;
      const from = data.from_user_id;
      const { connection, again, ...signal } = data.signal_data ?? {};
      const id = typeof connection === 'string' ? connection : null;
      const known = connectionsRef.current.get(from);
      let peer = peersRef.current.get(from);
      if (again) {
        // Their side of a connection this page made is gone.
        if (!known?.initiator || known.id !== id || remadeRef.current.has(from)) return;
        remadeRef.current.add(from);
        createPeer(from, true);
        return;
      }
      if (id && id !== known?.id) {
        // A new connection begins with an offer; anything else belongs to one that is gone.
        if (peer && signal.type !== 'offer') return;
        if (known) remadeRef.current.add(from);
        peer = createPeer(from, false, id);
      } else if (!peer) {
        if (id) return;
        peer = createPeer(from, false, null);
      }
      try { peer.signal(signal); } catch {}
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

    const onScreenChanged = (data: { huddle_id: string; user_id: string | null }) => {
      if (data.huddle_id !== huddleIdRef.current) return;
      heardSharer(data.user_id);
      setState(prev => ({ ...prev, screenSharer: data.user_id }));
      if (data.user_id !== selfUserIdRef.current) void endScreen(false);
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

    // Who is no longer in a room is not told when its call ends, so its ringing card and its mark go now, in every tab.
    // A call of their own there is ended by the server (huddle:ended).
    const offRoomGone = onSpaceAccessLost(socket, (spaceId) => {
      setActiveHuddles(prev => withoutRoom(prev, spaceId));
      setPendingRings(prev => prev.some(ring => ring.space_id === spaceId) ? prev.filter(ring => ring.space_id !== spaceId) : prev);
    });

    const requestHuddleSnapshot = () => socket.emit('huddle:list', {});

    const onSocketDisconnect = () => {
      if (!activeRef.current && !pendingRef.current) return;
      resetLocalSession();
      // Somebody who signs out has left the call: nothing is wrong.
      if (!signOutWaits()) reportError('connection', 'The huddle disconnected. Reconnect and join again.');
    };

    socket.on('huddle:joined', onJoined);
    socket.on('huddle:user_joined', onUserJoined);
    socket.on('huddle:user_left', onUserLeft);
    socket.on('huddle:signal', onSignal);
    socket.on('huddle:mute_changed', onMuteChanged);
    socket.on('huddle:screen_changed', onScreenChanged);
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
      socket.off('huddle:screen_changed', onScreenChanged);
      socket.off('huddle:ended', onEnded);
      socket.off('huddle:exists', onExists);
      socket.off('huddle:started', onHuddleStarted);
      socket.off('huddle:updated', onHuddleUpdated);
      socket.off('huddle:ring', onHuddleRing);
      socket.off('huddle:snapshot', onHuddleSnapshot);
      socket.off('huddle:error', onHuddleError);
      socket.off('connect', requestHuddleSnapshot);
      socket.off('disconnect', onSocketDisconnect);
      offRoomGone();
      clearResponseWatchdog();
      cleanup();
    };
  }, [armResponseWatchdog, clearResponseWatchdog, createPeer, cleanup, dropPeer, enabled, endScreen, forgetRemote, heardSharer, reportError, resetLocalSession, turnCameraOff]);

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
    if (!activeRef.current || !stream || cameraBusyRef.current || screenTrackRef.current || screenBusyRef.current && screenEndOpenRef.current) return;
    if (screenEndOpenRef.current && (!await confirmScreenEnd() || cameraBusyRef.current)) return;
    const people = participantCountRef.current;
    if (!videoAllowed(people)) {
      reportError('camera', videoLimitMessage(people));
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      reportError('camera', HUDDLE_CAMERA_UNSUPPORTED);
      return;
    }
    const mine = {};
    cameraBusyRef.current = mine;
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
      // The call ended or changed, or your screen took the camera's place, while the browser asked for the camera.
      if (streamRef.current !== stream || !activeRef.current || screenTrackRef.current) {
        camera.getTracks().forEach(t => t.stop());
        return;
      }
      // A fifth person may have joined while the browser asked: the limit is checked again before anything is sent.
      if (!videoAllowed(participantCountRef.current)) {
        camera.getTracks().forEach(t => t.stop());
        reportError('camera', videoLimitMessage(participantCountRef.current));
        return;
      }
      videoTrackRef.current = track;
      // A camera unplugged or taken away by the system ends the track: show the camera as off.
      track.addEventListener('ended', () => {
        if (videoTrackRef.current === track) turnCameraOff();
      });
      showPicture();
      setLocalVideo(new MediaStream([track]));
      // Open the call so you see yourself.
      setState(prev => ({ ...prev, cameraOn: true, expanded: true }));
    } catch (err) {
      const name = errorName(err);
      reportError('camera', cameraErrorMessage(name), name || undefined);
    } finally {
      if (cameraBusyRef.current === mine) cameraBusyRef.current = null;
    }
  }, [confirmScreenEnd, reportError, showPicture, turnCameraOff]);

  const toggleScreen = useCallback(async () => {
    if (screenTrackRef.current) {
      await endScreen(true);
      return;
    }
    const stream = streamRef.current;
    const huddleId = huddleIdRef.current;
    if (!activeRef.current || !stream || !huddleId || screenBusyRef.current) return;
    const mine = {};
    screenBusyRef.current = mine;
    const sameCall = () => streamRef.current === stream && activeRef.current;
    try {
      let screen: MediaStreamTrack;
      try {
        const picked = await navigator.mediaDevices.getDisplayMedia({
          audio: false,
          video: { width: { max: 1920 }, height: { max: 1920 }, frameRate: { ideal: 15, max: 30 } },
        });
        const [picture, ...rest] = [...picked.getVideoTracks(), ...picked.getAudioTracks()];
        const usable = picture?.kind === 'video';
        for (const track of usable ? rest : picked.getTracks()) track.stop();
        if (!usable) {
          reportError('screen', SCREEN_NO_PICTURE);
          return;
        }
        screen = picture;
      } catch (err) {
        const name = errorName(err);
        const message = screenErrorMessage(name, err instanceof Error || err instanceof DOMException ? err.message : '');
        if (message) reportError('screen', message, name || undefined);
        return;
      }
      // The call ended or changed while the chooser was open: the server must not hear of this screen.
      if (!sameCall()) {
        screen.stop();
        return;
      }
      // Text stays sharp when the connection is slow: fewer pictures instead of smaller ones.
      screen.contentHint = 'detail';
      // From here the call may say "screen" at any moment, so the camera sends nothing until this is settled.
      askingScreenRef.current = true;
      showPicture();
      const answer = await askScreen(huddleId, true);
      // The call ended or changed meanwhile: leaving took back the share.
      if (!sameCall()) {
        screen.stop();
        return;
      }
      askingScreenRef.current = false;
      // An answer settles an earlier end that was still open.
      if (answer) screenEndOpenRef.current = false;
      const people = participantCountRef.current;
      const refused = answer === null ? SCREEN_FAILED
        : 'error' in answer ? answer.error
          : videoAllowed(people) ? null : SCREEN_TURNED_OFF;
      if (refused || screen.readyState === 'ended') {
        screen.stop();
        if (refused) {
          // Without an answer it may have begun all the same. The camera does not wait for this one.
          if (!answer || 'ok' in answer) void askScreen(huddleId, false);
          reportError('screen', refused);
          showPicture();
        } else {
          screenEndOpenRef.current = true;
          await confirmScreenEnd();
        }
        return;
      }
      screenTrackRef.current = screen;
      sharerRef.current = selfUserIdRef.current;
      showPicture();
      // The browser's own "Stop sharing", or a shared window that closed.
      screen.addEventListener('ended', () => {
        if (screenTrackRef.current === screen) void endScreen(true);
      });
      setState(prev => ({ ...prev, sharingScreen: true, screenSharer: selfUserIdRef.current }));
    } finally {
      if (screenBusyRef.current === mine) screenBusyRef.current = null;
    }
  }, [askScreen, confirmScreenEnd, endScreen, reportError, showPicture]);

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

  // Other people whose picture is playing: the screen of whoever shares, the camera of everyone else. mediaVersion changes whenever one of their tracks does.
  const remoteVideos = useMemo(() => {
    const videos = new Map<string, MediaStream>();
    for (const [userId, remoteStream] of remoteStreams) {
      if (pictureFits(pictures.get(userId), userId === state.screenSharer) && hasLiveVideo(remoteStream)) videos.set(userId, remoteStream);
    }
    return videos;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteStreams, mediaVersion, pictures, state.screenSharer]);

  return {
    ...state,
    connection,
    localVideo,
    remoteStreams,
    remoteVideos,
    toggleCamera,
    canShareScreen: typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function',
    toggleScreen,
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
