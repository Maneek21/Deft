'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Mic, MicOff, PhoneOff, ChevronUp, ChevronDown, Video, VideoOff, ScreenShare, ScreenShareOff } from 'lucide-react';
import { useChatContext } from '@/lib/chat-context';
import { chatPlace } from '@/lib/chat-place';
import {
  callStatusText,
  firstName,
  HUDDLE_CANT_CONNECT_HELP,
  huddlePlace,
  SCREEN_ENDING_NOTE,
  SCREEN_LIMIT_NOTE,
  videoAllowed,
  videoLimitMessage,
  type CallConnection,
} from '@/lib/huddle-call';
import { CALL_BOTTOM, useCallDock, useCallStrip } from '@/lib/bottom-dock';
import { PersonAvatar } from './person-avatar';

type HuddleMember = {
  id: string;
  name: string;
  avatar_url?: string | null;
};

type Participant = { user_id: string; user_name: string; muted: boolean };

type OverlayProps = {
  huddleId: string;
  spaceId: string;
  participants: Participant[];
  muted: boolean;
  duration: number;
  expanded: boolean;
  speakingMap: Map<string, boolean>;
  /** lib/huddle-call.ts: shown in place of the timer until the call reaches someone. */
  connection: CallConnection;
  selfUserId: string | null;
  cameraOn: boolean;
  /** Your own camera, for the self-view. */
  localVideo: MediaStream | null;
  /** Other people's streams that carry live video, by user id. */
  remoteVideos: ReadonlyMap<string, MediaStream>;
  onToggleMute: () => void;
  onToggleExpanded: () => void;
  onLeave: () => void;
  onToggleCamera: () => void;
  screen?: {
    /** Who shares their screen, from the call's room state: their picture is a screen, everyone else's a camera. */
    sharer: string | null;
    /** You do, and it is being sent. */
    mine: boolean;
    /** You stopped, and the call has not confirmed it yet. */
    ending?: boolean;
    /** This browser can share a screen (phones cannot). */
    supported: boolean;
    onToggle: () => void;
  };
};

/** `place` is written as it is said: "#launch" for a channel, the other people for a message between people. */
type ViewProps = OverlayProps & { place: string; orgMembers: HuddleMember[] };

/** What every view needs to draw the call: status, camera and video, already worked out once. */
type CallView = {
  place: string;
  participants: Participant[];
  orgMembers: HuddleMember[];
  speakingMap: Map<string, boolean>;
  muted: boolean;
  duration: number;
  connection: CallConnection;
  selfUserId: string | null;
  cameraOn: boolean;
  /** Why the camera can't be turned on, or null when it can. */
  cameraBlockedReason: string | null;
  /** One line under the people: why the camera or the screen can't be used, or when the camera comes back. */
  note: string | null;
  /** Your screen is being shared. */
  sharingScreen: boolean;
  /** Somebody else's shared screen. The stream is null until the picture arrives. */
  watching: { userId: string; name: string; firstName: string; stream: MediaStream | null } | null;
  /** Null where this browser can't share a screen. */
  onToggleScreen: (() => void) | null;
  /** Why sharing can't be started, or null when it can. */
  screenBlockedReason: string | null;
  videoFor: (userId: string) => MediaStream | null;
  anyVideo: boolean;
  onToggleMute: () => void;
  onToggleCamera: () => void;
  onLeave: () => void;
};

export function HuddleOverlay(props: OverlayProps) {
  const { spaces, orgMembers } = useChatContext();
  const space = spaces.find(s => s.id === props.spaceId);
  const chat = space && chatPlace(space, props.selfUserId ? { id: props.selfUserId } : null, orgMembers);
  // The invitation's own words; it leaves a direct message unnamed, where who it is with says it.
  const place = space && chat ? huddlePlace({ space_id: space.id, space_name: chat.label }, spaces) ?? chat.said : 'Huddle';
  return <HuddleOverlayView {...props} place={place} orgMembers={orgMembers} />;
}

export function HuddleOverlayView({
  place, orgMembers, participants: roster, muted, duration, expanded, speakingMap, connection, selfUserId,
  cameraOn, localVideo, remoteVideos, onToggleMute, onToggleExpanded, onLeave, onToggleCamera, screen,
}: ViewProps) {
  // The server lists each person once; a stale or out-of-order roster still gets one tile (and one React key) each.
  const participants = roster.filter((p, i) => roster.findIndex(q => q.user_id === p.user_id) === i);
  const sharingScreen = screen?.mine ?? false;
  const sharer = participants.find(p => p.user_id === screen?.sharer && p.user_id !== selfUserId);
  const sharerName = sharer && (orgMembers.find(m => m.id === sharer.user_id)?.name || sharer.user_name || 'User');
  const watching = sharer && sharerName && !sharingScreen
    ? { userId: sharer.user_id, name: sharerName, firstName: firstName(sharerName), stream: remoteVideos.get(sharer.user_id) ?? null }
    : null;
  const tooMany = !videoAllowed(participants.length);
  // Turning the camera off is always allowed; turning it on is for calls of up to four.
  const cameraBlockedReason = cameraOn ? null
    : tooMany ? videoLimitMessage(participants.length)
      : sharingScreen ? 'Stop sharing your screen to turn on your camera.'
        : screen?.ending ? SCREEN_ENDING_NOTE : null;
  const videoFor = (userId: string): MediaStream | null => {
    // The picture of whoever shares is their screen, shown on its own.
    if (userId === screen?.sharer || (sharingScreen && userId === selfUserId)) return null;
    if (userId === selfUserId) return cameraOn ? localVideo : null;
    return remoteVideos.get(userId) ?? null;
  };
  const call: CallView = {
    place, participants, orgMembers, speakingMap, muted, duration, connection, selfUserId, cameraOn,
    cameraBlockedReason,
    note: tooMany && cameraBlockedReason && screen?.supported ? `${cameraBlockedReason} ${SCREEN_LIMIT_NOTE}`
      : cameraBlockedReason ?? (sharingScreen ? 'Your camera comes back when you stop sharing.' : null),
    sharingScreen, watching,
    onToggleScreen: screen?.supported || sharingScreen ? screen!.onToggle : null,
    screenBlockedReason: sharingScreen ? null
      : tooMany ? `${videoLimitMessage(participants.length)} ${SCREEN_LIMIT_NOTE}`
        : watching ? `${watching.firstName} is sharing already` : null,
    videoFor,
    anyVideo: participants.some(p => videoFor(p.user_id) !== null),
    onToggleMute, onToggleCamera, onLeave,
  };
  // The strip stands above the message box, and alerts above whichever of these is on screen.
  const sheet = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const phoneStrip = useRef<HTMLDivElement>(null);
  const laptopStrip = useRef<HTMLDivElement>(null);
  useCallDock(sheet);
  useCallDock(panel);
  useCallStrip(phoneStrip);
  useCallStrip(laptopStrip);

  return (
    <>
      {/* Mobile expanded sheet — full-screen modal with backdrop. Desktop uses
          the floating panel below the bar. */}
      {expanded && (
        <>
          {/* Backdrop — mobile only, dims chat behind the sheet */}
          <div
            className="md:hidden fixed inset-0 z-[59] bg-black/50 motion-safe:animate-[fade-in_150ms_ease-out]"
            onClick={onToggleExpanded}
            aria-hidden
          />

          {/* Mobile sheet — slides up from bottom, ~75vh tall (taller with video) */}
          <div
            ref={sheet}
            data-huddle-view="sheet-phone"
            className="md:hidden fixed left-0 right-0 bottom-0 z-[61] rounded-t-2xl flex flex-col motion-safe:animate-[huddleSlideUp_200ms_cubic-bezier(0.16,1,0.3,1)]"
            style={{
              background: 'var(--surface-container)',
              // A phone held sideways gives a shared screen all of its height.
              maxHeight: call.watching ? 'max(90dvh, min(100dvh, 480px))' : call.anyVideo ? '90dvh' : '75dvh',
              paddingBottom: 'max(env(safe-area-inset-bottom), 8px)',
              boxShadow: 'var(--shadow-dialog)',
            }}
            role="dialog"
            aria-modal="true"
            aria-label={`Huddle in ${place}`}
          >
            <ExpandedSheetMobile call={call} onMinimize={onToggleExpanded} />
          </div>
        </>
      )}

      {/* Desktop expanded panel — stands on the compact bar, in the notice column's place */}
      {expanded && (
        <div
          ref={panel}
          data-huddle-view="panel-laptop"
          // In a low window (a phone held sideways) a shared screen covers the strip: the panel has all of its buttons.
          className={`hidden md:block fixed right-4 overflow-y-auto rounded-xl ${call.watching ? 'z-[61] [@media(max-height:520px)]:!bottom-2 [@media(max-height:520px)]:!max-h-[calc(100dvh-16px)]' : 'z-[60]'}`}
          // --call-room is the strip's height with 8px on either side.
          style={{ bottom: `calc(${CALL_BOTTOM} + var(--call-room, 64px) - 8px)`, maxHeight: `calc(100dvh - ${CALL_BOTTOM} - var(--call-room, 64px) - 8px)`, boxShadow: 'var(--shadow-pop)' }}
        >
          <ExpandedPanelDesktop call={call} onMinimize={onToggleExpanded} />
        </div>
      )}

      {/* Compact bar — above the open message box (lib/bottom-dock.ts): on the
          right on a computer, full-width with gutters on a phone. The mobile bar is hidden while
          the sheet is open since the sheet itself includes a header with
          duration + minimize. */}
      {!expanded && (
        <div
          ref={phoneStrip}
          data-huddle-view="compact-phone"
          className="md:hidden fixed left-0 right-0 z-[60]"
          style={{
            bottom: CALL_BOTTOM,
            paddingLeft: 'max(env(safe-area-inset-left, 0px), 8px)',
            paddingRight: 'max(env(safe-area-inset-right, 0px), 8px)',
          }}
        >
          <ShareBar call={call} onWatch={onToggleExpanded} />
          <CompactBarMobile call={call} onToggleExpanded={onToggleExpanded} />
        </div>
      )}

      <div ref={laptopStrip} data-huddle-view="compact-laptop" className="hidden md:block fixed right-4 z-[60]" style={{ bottom: CALL_BOTTOM }}>
        <ShareBar call={call} onWatch={expanded ? undefined : onToggleExpanded} />
        <CompactBarDesktop call={call} expanded={expanded} onToggleExpanded={onToggleExpanded} />
      </div>

      {/* Shared keyframes */}
      <style>{`
        @keyframes huddleSlideUp {
          from { transform: translateY(100%); }
          to { transform: translateY(0); }
        }
        @keyframes fade-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
      `}</style>
    </>
  );
}

// ═══ Call status: the dot and the line under the room name ═══

const STATUS_COLOR: Record<CallConnection, string> = {
  alone: 'var(--status-green)',
  connected: 'var(--status-green)',
  connecting: 'var(--status-amber)',
  failed: 'var(--status-red)',
};

function StatusDot({ connection, size }: { connection: CallConnection; size: 8 | 10 }) {
  const color = STATUS_COLOR[connection];
  const box = size === 8 ? 'w-2 h-2' : 'w-2.5 h-2.5';
  return (
    <div className="relative flex-shrink-0" aria-hidden>
      <div className={`${box} rounded-full`} style={{ background: color }} />
      {connection !== 'failed' && (
        <div className={`absolute inset-0 ${box} rounded-full motion-safe:animate-ping opacity-40`} style={{ background: color }} />
      )}
    </div>
  );
}

function StatusLine({ call, className }: { call: CallView; className: string }) {
  const failed = call.connection === 'failed';
  return (
    <div
      role="status"
      aria-live="polite"
      className={`${className} tabular-nums`}
      style={{ color: failed ? 'var(--danger)' : 'var(--outline)', fontWeight: failed ? 600 : undefined }}
    >
      {callStatusText(call.connection, call.duration, call.participants.length)}
    </div>
  );
}

function CantConnectHelp({ call }: { call: CallView }) {
  if (call.connection !== 'failed') return null;
  return (
    <p className="px-4 py-2 text-[12px] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
      {HUDDLE_CANT_CONNECT_HELP}
    </p>
  );
}

// ═══ Video ═══

function VideoView({ stream, mirrored = false, label, whole = false, onShape }: {
  stream: MediaStream;
  mirrored?: boolean;
  label: string;
  /** Show all of the picture, with room beside it, instead of filling the tile. */
  whole?: boolean;
  /** Told the picture's width divided by its height, now and when it changes. Must not change between renders. */
  onShape?: (shape: number) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    el.play().catch(() => {});
    return () => { if (el.srcObject === stream) el.srcObject = null; };
  }, [stream]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !onShape) return;
    const tell = () => { if (el.videoWidth && el.videoHeight) onShape(el.videoWidth / el.videoHeight); };
    tell();
    el.addEventListener('resize', tell);
    return () => el.removeEventListener('resize', tell);
  }, [onShape]);
  // Muted: the call's sound plays through the hook's audio elements, never twice.
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      data-huddle-video={label}
      className={`absolute inset-0 w-full h-full ${whole ? 'object-contain' : 'object-cover'}`}
      style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
    />
  );
}

/** On one line: a long name is cut, never what it is about. */
function WhoShares({ name }: { name: string }) {
  return (
    <span className="flex min-w-0" title={name}>
      <span className="min-w-0 truncate">{name}</span>
      <span className="flex-shrink-0 whitespace-pre"> is sharing their screen</span>
    </span>
  );
}

/** Somebody else's screen: as large as --screen-room allows, never cropped, with who shares it. */
function SharedScreen({ watching }: { watching: NonNullable<CallView['watching']> }) {
  const [shape, setShape] = useState(16 / 9);
  return (
    <div role="group" aria-label={`${watching.name}'s screen`} className="min-w-0 flex-1">
      <p role="status" className="mb-2 flex items-center gap-1.5 text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>
        <ScreenShare size={14} className="flex-shrink-0" aria-hidden />
        <WhoShares name={watching.firstName} />
      </p>
      <div
        className="relative w-full overflow-hidden rounded-lg"
        style={{ aspectRatio: shape, maxHeight: 'max(140px, var(--screen-room))', background: 'var(--surface-container-low)' }}
      >
        {watching.stream ? (
          <VideoView stream={watching.stream} label="screen" whole onShape={setShape} />
        ) : (
          <p className="absolute inset-0 flex items-center justify-center text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            Waiting for the picture…
          </p>
        )}
      </div>
    </div>
  );
}

/** On the call strip, so on every page: that you share your screen, with Stop; or who else does, with the way to see it. */
function ShareBar({ call, onWatch }: { call: CallView; onWatch?: () => void }) {
  const { sharingScreen, watching } = call;
  if (!sharingScreen && !(watching && onWatch)) return null;
  return (
    <div
      // As wide as the strip it stands on, however long the name is.
      className="mb-2 flex w-0 min-w-full items-center gap-2 rounded-xl py-2 pl-3 pr-2"
      style={{ background: 'var(--surface-container)', border: `1px solid ${sharingScreen ? 'var(--danger)' : 'var(--ghost-border)'}`, boxShadow: 'var(--shadow-pop)' }}
    >
      <ScreenShare size={16} className="flex-shrink-0" aria-hidden style={{ color: sharingScreen ? 'var(--danger)' : 'var(--on-surface-variant)' }} />
      <p role="status" className="min-w-0 flex-1 text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>
        {sharingScreen ? "You're sharing your screen" : <WhoShares name={watching!.firstName} />}
      </p>
      {sharingScreen ? (
        <button type="button" onClick={call.onToggleScreen!} aria-label="Stop sharing your screen" className="deft-btn deft-btn-danger flex-shrink-0">Stop</button>
      ) : (
        <button type="button" onClick={onWatch} aria-label={`Watch ${watching!.firstName}'s screen`} className="deft-btn deft-btn-secondary flex-shrink-0">Watch</button>
      )}
    </div>
  );
}

/**
 * Tiles for a call with video: each person's camera, or their avatar while it's off. With a shared screen they are
 * small: in one row below it, or in a column beside it.
 */
function VideoGrid({ call, aspect, small }: { call: CallView; aspect: 'portrait' | 'landscape'; small?: 'row' | 'column' }) {
  return (
    <div data-huddle-grid="video" className={`grid ${small === 'row' ? 'grid-cols-4' : small === 'column' ? 'w-32 max-h-[calc(max(140px,var(--screen-room))+28px)] flex-shrink-0 content-start overflow-y-auto' : 'grid-cols-2'} gap-2`}>
      {call.participants.map((p) => {
        const member = call.orgMembers.find(m => m.id === p.user_id);
        const name = member?.name || p.user_name || 'User';
        const isSelf = p.user_id === call.selfUserId;
        const stream = call.videoFor(p.user_id);
        const speaking = call.speakingMap.get(p.user_id);
        const picture = p.user_id === call.watching?.userId ? 'sharing their screen'
          : isSelf && call.sharingScreen ? 'sharing your screen' : `camera ${stream ? 'on' : 'off'}`;
        const label = `${name}${isSelf ? ' (you)' : ''}, ${picture}${p.muted ? ', muted' : ''}`;
        return (
          <div
            key={p.user_id}
            role="group"
            aria-label={label}
            className={`relative overflow-hidden rounded-lg ${small ? 'h-[72px]' : aspect === 'portrait' ? 'aspect-[3/4]' : 'aspect-video'}`}
            style={{
              background: 'var(--surface-container-low)',
              boxShadow: speaking ? 'inset 0 0 0 3px var(--status-green)' : undefined,
            }}
          >
            {stream ? (
              <VideoView stream={stream} mirrored={isSelf} label={isSelf ? 'self' : p.user_id} />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center">
                <ParticipantDot name={name} avatarUrl={member?.avatar_url} muted={p.muted} speaking={speaking} size={small ? 32 : 48} fontSize={small ? 12 : 16} silent />
              </div>
            )}
            <div className="absolute left-1.5 bottom-1.5 right-1.5 flex items-center gap-1 min-w-0" aria-hidden>
              <span className="text-[11px] font-medium truncate px-1.5 py-0.5 rounded"
                style={{ background: 'rgba(0,0,0,0.55)', color: 'white' }}>
                {isSelf ? 'You' : firstName(name)}
              </span>
              {p.muted && (
                <span className="flex items-center justify-center w-5 h-5 rounded-full flex-shrink-0" style={{ background: 'var(--danger-fill)' }}>
                  <MicOff size={11} color="var(--on-primary-container)" />
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function screenLabel(sharing: boolean): string {
  return sharing ? 'Stop sharing' : 'Share screen';
}

function cameraLabel(cameraOn: boolean): string {
  return cameraOn ? 'Turn camera off' : 'Turn camera on';
}

// ═══ Mobile Compact Bar ═══
// Full-width pill above the composer. 56px tall. Tap left half to expand.
// Right side has 44x44 mic toggle + 44x44 red Leave button.

function CompactBarMobile({ call, onToggleExpanded }: { call: CallView; onToggleExpanded: () => void }) {
  const { participants, orgMembers, speakingMap, muted } = call;
  return (
    <div
      className="flex items-center gap-2 pl-3 pr-2 py-2 rounded-xl"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        boxShadow: 'var(--shadow-pop)',
      }}
    >
      {/* Tappable info area — expands the sheet */}
      <button
        type="button"
        onClick={onToggleExpanded}
        aria-label={`Open huddle in ${call.place.replace(/^#/, '')}`}
        className="flex items-center gap-2 flex-1 min-w-0 min-h-[44px] text-left"
      >
        <StatusDot connection={call.connection} size={10} />

        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-semibold truncate" style={{ color: 'var(--on-surface)' }}>
            {call.place}
          </div>
          <StatusLine call={call} className="text-[11px]" />
        </div>

        {/* Compact participant strip */}
        <div className="flex -space-x-1.5 flex-shrink-0">
          {participants.slice(0, 3).map((p) => {
            const member = orgMembers.find(m => m.id === p.user_id);
            const speaking = speakingMap.get(p.user_id);
            return (
              <ParticipantDot
                key={p.user_id}
                name={member?.name}
                avatarUrl={member?.avatar_url}
                muted={p.muted}
                speaking={speaking}
                size={28}
              />
            );
          })}
          {participants.length > 3 && (
            <div className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-medium border-2"
              style={{ background: 'var(--surface-container-low)', color: 'var(--outline)', borderColor: 'var(--surface-container)' }}>
              +{participants.length - 3}
            </div>
          )}
        </div>
      </button>

      {/* Mic toggle — 44x44 */}
      <button
        type="button"
        onClick={call.onToggleMute}
        aria-label={muted ? 'Unmute' : 'Mute'}
        className="flex items-center justify-center min-w-[44px] min-h-[44px] rounded-full flex-shrink-0 transition-colors"
        style={{ background: muted ? 'var(--danger-subtle)' : 'var(--surface-container-high)', color: muted ? 'var(--danger)' : 'var(--on-surface)' }}
      >
        {muted ? <MicOff size={18} /> : <Mic size={18} />}
      </button>

      {/* Leave — 44x44, red, prominent */}
      <button
        type="button"
        onClick={call.onLeave}
        aria-label="Leave huddle"
        className="flex items-center justify-center min-w-[44px] min-h-[44px] rounded-full flex-shrink-0 transition-opacity hover:opacity-90"
        style={{ background: 'var(--danger-fill)', color: 'var(--on-primary-container)' }}
      >
        <PhoneOff size={18} />
      </button>
    </div>
  );
}

// ═══ Mobile Expanded Sheet ═══

function ExpandedSheetMobile({ call, onMinimize }: { call: CallView; onMinimize: () => void }) {
  const { participants, orgMembers, speakingMap, muted, cameraOn } = call;
  return (
    <>
      {/* Drag handle */}
      <div className="flex justify-center pt-2 pb-1 flex-shrink-0">
        <div className="w-10 h-1 rounded-full" style={{ background: 'var(--outline-variant)' }} />
      </div>

      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <StatusDot connection={call.connection} size={10} />
          <div className="min-w-0">
            <div className="text-[14px] font-semibold truncate" style={{ color: 'var(--on-surface)' }}>
              {call.place}
            </div>
            <StatusLine call={call} className="text-[12px]" />
          </div>
        </div>

        <button
          onClick={onMinimize}
          aria-label="Minimize huddle"
          className="flex items-center justify-center min-w-[44px] min-h-[44px] rounded-md flex-shrink-0"
          style={{ color: 'var(--outline)' }}
        >
          <ChevronDown size={20} />
        </button>
      </div>

      <CantConnectHelp call={call} />

      {call.sharingScreen && <div className="px-3 flex-shrink-0"><ShareBar call={call} /></div>}

      {/* Participants — video tiles when anyone's camera is on, else the avatar grid */}
      {call.anyVideo || call.watching ? (
        // --screen-room: what the sheet's other parts leave of its height.
        <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-3 py-2 [--screen-room:calc(90dvh-330px)]">
          {call.watching && <SharedScreen key={call.watching.userId} watching={call.watching} />}
          <VideoGrid call={call} aspect="portrait" small={call.watching ? 'row' : undefined} />
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto px-4 py-3"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 16, alignContent: 'start' }}>
          {participants.map((p) => {
            const member = orgMembers.find(m => m.id === p.user_id);
            const speaking = speakingMap.get(p.user_id);
            const name = member?.name || 'User';
            return (
              <div key={p.user_id} className="flex flex-col items-center gap-2">
                <div className="relative">
                  <ParticipantDot name={name} avatarUrl={member?.avatar_url} muted={p.muted} speaking={speaking} size={72} fontSize={24} />
                  {p.muted && (
                    <div className="absolute bottom-0 right-0 w-6 h-6 rounded-full flex items-center justify-center border-2"
                      style={{ background: 'var(--danger-fill)', borderColor: 'var(--surface-container)' }}>
                      <MicOff size={12} color="var(--on-primary-container)" />
                    </div>
                  )}
                </div>
                {/* The avatar says the whole name, muted and speaking. */}
                <span aria-hidden className="text-[12px] truncate max-w-full text-center font-medium"
                  style={{ color: speaking ? 'var(--status-done-fg)' : 'var(--on-surface)' }}>
                  {firstName(name)}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {call.note && (
        <p className="px-4 pb-1 text-[11px] text-center flex-shrink-0" style={{ color: 'var(--outline)' }}>
          {call.note}
        </p>
      )}

      {/* Bottom controls bar — labeled 64px tiles + prominent red Leave */}
      <div className="flex items-center justify-around px-2 py-3 flex-shrink-0"
        style={{ borderTop: '1px solid var(--ghost-border)' }}>
        <ControlTile
          icon={muted ? <MicOff size={20} /> : <Mic size={20} />}
          label={muted ? 'Unmute' : 'Mute'}
          onClick={call.onToggleMute}
          active={muted}
          activeBg="var(--danger-subtle)"
          activeColor="var(--danger)"
        />
        <ControlTile
          icon={cameraOn ? <Video size={20} /> : <VideoOff size={20} />}
          label="Camera"
          ariaLabel={cameraLabel(cameraOn)}
          pressed={cameraOn}
          title={call.cameraBlockedReason ?? undefined}
          onClick={call.onToggleCamera}
          active={cameraOn}
          activeBg="var(--status-done-bg)"
          activeColor="var(--status-done-fg)"
          disabled={call.cameraBlockedReason !== null}
        />
        {call.onToggleScreen && (
          <ControlTile
            icon={call.sharingScreen ? <ScreenShareOff size={20} /> : <ScreenShare size={20} />}
            label={screenLabel(call.sharingScreen)}
            pressed={call.sharingScreen}
            title={call.screenBlockedReason ?? undefined}
            onClick={call.onToggleScreen}
            active={call.sharingScreen}
            activeBg="var(--danger-subtle)"
            activeColor="var(--danger)"
            disabled={call.screenBlockedReason !== null}
          />
        )}
        <ControlTile
          icon={<PhoneOff size={20} />}
          label="Leave"
          ariaLabel="Leave huddle"
          onClick={call.onLeave}
          activeBg="var(--danger-fill)"
          activeColor="var(--on-primary-container)"
          alwaysActive
        />
      </div>
    </>
  );
}

function ControlTile({
  icon, label, ariaLabel, pressed, title, onClick, active, alwaysActive, activeBg, activeColor, disabled,
}: {
  icon: React.ReactNode;
  label: string;
  ariaLabel?: string;
  pressed?: boolean;
  title?: string;
  onClick: () => void;
  active?: boolean;
  alwaysActive?: boolean;
  activeBg?: string;
  activeColor?: string;
  disabled?: boolean;
}) {
  const isActive = active || alwaysActive;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel ?? label}
      aria-pressed={pressed}
      title={title}
      className="flex flex-col items-center gap-1 min-w-[60px] min-h-[64px] py-1.5 rounded-xl disabled:opacity-40 transition-colors"
      style={{
        background: isActive ? activeBg : 'transparent',
      }}
    >
      <div
        className="flex items-center justify-center w-11 h-11 rounded-full"
        style={{
          background: isActive ? 'transparent' : 'var(--surface-container-low)',
          color: isActive ? activeColor : 'var(--on-surface)',
        }}
      >
        {icon}
      </div>
      <span className="text-[11px] font-medium" style={{ color: isActive ? activeColor : 'var(--on-surface-variant)' }}>
        {label}
      </span>
    </button>
  );
}

// ═══ Desktop Compact Bar ═══

function CompactBarDesktop({ call, expanded, onToggleExpanded }: {
  call: CallView;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { participants, orgMembers, speakingMap, muted, cameraOn } = call;
  return (
    <div
      // As wide as the notice column, so the time and "5 people" fit; wider on touch, where its buttons are 44px.
      className="flex w-[360px] items-center gap-1.5 px-3 py-2 rounded-xl cursor-pointer select-none pointer-coarse:w-[440px]"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        boxShadow: 'var(--shadow-pop)',
      }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        onToggleExpanded();
      }}
    >
      <StatusDot connection={call.connection} size={8} />

      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-semibold truncate" style={{ color: 'var(--on-surface)' }}>
          {call.place}
        </div>
        <StatusLine call={call} className="text-[11px] truncate" />
      </div>

      <div className="flex -space-x-1.5 flex-shrink-0">
        {participants.slice(0, 3).map((p) => {
          const member = orgMembers.find(m => m.id === p.user_id);
          const speaking = speakingMap.get(p.user_id);
          return (
            <ParticipantDot
              key={p.user_id}
              name={member?.name}
              avatarUrl={member?.avatar_url}
              muted={p.muted}
              speaking={speaking}
              size={24}
            />
          );
        })}
        {participants.length > 3 && (
          <div className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-medium border-2"
            style={{ background: 'var(--surface-container-low)', color: 'var(--outline)', borderColor: 'var(--surface-container)' }}>
            +{participants.length - 3}
          </div>
        )}
      </div>

      <button type="button" onClick={call.onToggleMute}
        className="deft-control flex h-7 w-7 items-center justify-center rounded-full transition-colors flex-shrink-0"
        style={{ background: muted ? 'var(--danger-subtle)' : 'var(--surface-container-high)', color: muted ? 'var(--danger)' : 'var(--on-surface)' }}
        aria-label={muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'}
        title={muted ? 'Unmute' : 'Mute'}>
        {muted ? <MicOff size={15} /> : <Mic size={15} />}
      </button>

      <button type="button" onClick={call.onToggleCamera}
        className="deft-control flex h-7 w-7 items-center justify-center rounded-full transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
        style={{ background: cameraOn ? 'var(--status-done-bg)' : 'var(--surface-container-high)', color: cameraOn ? 'var(--status-done-fg)' : 'var(--on-surface)' }}
        aria-label={cameraLabel(cameraOn)}
        aria-pressed={cameraOn}
        disabled={call.cameraBlockedReason !== null}
        title={call.cameraBlockedReason ?? cameraLabel(cameraOn)}>
        {cameraOn ? <Video size={15} /> : <VideoOff size={15} />}
      </button>

      <button type="button" onClick={onToggleExpanded}
        className="deft-icon-button min-h-7 min-w-7 flex-shrink-0"
        style={{ color: 'var(--outline)' }}
        aria-label={expanded ? 'Minimize huddle' : 'Expand huddle'}
        title={expanded ? 'Minimize' : 'Expand'}>
        {expanded ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
      </button>

      <button type="button" onClick={call.onLeave}
        className="deft-control flex h-7 w-7 items-center justify-center rounded-full flex-shrink-0 transition-opacity hover:opacity-90"
        style={{ background: 'var(--danger-fill)', color: 'var(--on-primary-container)' }}
        aria-label="Leave huddle"
        title="Leave huddle">
        <PhoneOff size={15} />
      </button>
    </div>
  );
}

// ═══ Desktop Expanded Panel ═══

function ExpandedPanelDesktop({ call, onMinimize }: { call: CallView; onMinimize: () => void }) {
  const { participants, orgMembers, speakingMap, muted, cameraOn } = call;
  return (
    <div
      className="rounded-xl overflow-hidden motion-safe:animate-[huddleSlideUp_150ms_ease-out]"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        width: call.watching ? 'min(960px, calc(100vw - 32px))' : call.anyVideo ? 400 : 360,
      }}
    >
      <div className="flex items-center justify-between px-4 py-3"
        style={{ borderBottom: '1px solid var(--ghost-border)' }}>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <StatusDot connection={call.connection} size={8} />
            <span className="text-[13px] font-semibold truncate" style={{ color: 'var(--on-surface)' }}>
              {call.place}
            </span>
            <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}>
              Huddle
            </span>
          </div>
          <StatusLine call={call} className="text-[11px] mt-0.5 ml-4" />
        </div>
        <button type="button" onClick={onMinimize} className="deft-icon-button"
          aria-label="Minimize huddle"
          style={{ color: 'var(--outline)' }} title="Minimize">
          <ChevronDown size={16} />
        </button>
      </div>

      <CantConnectHelp call={call} />

      {call.anyVideo || call.watching ? (
        <div
          className={`p-3 ${call.watching ? 'flex gap-2 [@media(max-height:520px)]:![--screen-room:calc(100dvh-210px)]' : 'max-h-[360px] overflow-y-auto'}`}
          // What the window leaves above the strip, less the panel's other parts and one notice above the panel.
          style={{ '--screen-room': `calc(100dvh - ${CALL_BOTTOM} - var(--call-room, 64px) - 306px)` } as CSSProperties}
        >
          {call.watching && <SharedScreen key={call.watching.userId} watching={call.watching} />}
          <VideoGrid call={call} aspect="landscape" small={call.watching ? 'column' : undefined} />
        </div>
      ) : (
        <div className="p-4 max-h-[240px] overflow-y-auto"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))', gap: 12 }}>
          {participants.map((p) => {
            const member = orgMembers.find(m => m.id === p.user_id);
            const speaking = speakingMap.get(p.user_id);
            const name = member?.name || 'User';
            return (
              <div key={p.user_id} className="flex flex-col items-center gap-1.5">
                <div className="relative">
                  <ParticipantDot name={name} avatarUrl={member?.avatar_url} muted={p.muted} speaking={speaking} size={48} fontSize={16} />
                  {p.muted && (
                    <div className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full flex items-center justify-center"
                      style={{ background: 'var(--danger-fill)' }}>
                      <MicOff size={9} color="var(--on-primary-container)" />
                    </div>
                  )}
                </div>
                <span aria-hidden className="text-[11px] truncate max-w-[72px] text-center"
                  style={{ color: speaking ? 'var(--status-done-fg)' : 'var(--on-surface-variant)' }}>
                  {firstName(name)}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {call.note && (
        <p className="px-4 pb-2 text-[11px] text-center" style={{ color: 'var(--outline)' }}>
          {call.note}
        </p>
      )}

      <div className="flex items-center justify-center gap-3 px-4 py-3"
        style={{ borderTop: '1px solid var(--ghost-border)' }}>
        <button type="button" onClick={call.onToggleMute}
          className="p-2.5 rounded-full transition-colors"
          style={{ background: muted ? 'var(--danger-subtle)' : 'var(--surface-container-high)', color: muted ? 'var(--danger)' : 'var(--on-surface)' }}
          aria-label={muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'}
          title={muted ? 'Unmute' : 'Mute'}>
          {muted ? <MicOff size={18} /> : <Mic size={18} />}
        </button>

        <button type="button" onClick={call.onToggleCamera}
          className="p-2.5 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ background: cameraOn ? 'var(--status-done-bg)' : 'var(--surface-container-high)', color: cameraOn ? 'var(--status-done-fg)' : 'var(--on-surface)' }}
          aria-label={cameraLabel(cameraOn)}
          aria-pressed={cameraOn}
          disabled={call.cameraBlockedReason !== null}
          title={call.cameraBlockedReason ?? cameraLabel(cameraOn)}>
          {cameraOn ? <Video size={18} /> : <VideoOff size={18} />}
        </button>

        {call.onToggleScreen && (
          <button type="button" onClick={call.onToggleScreen}
            className="p-2.5 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ background: call.sharingScreen ? 'var(--danger-subtle)' : 'var(--surface-container-high)', color: call.sharingScreen ? 'var(--danger)' : 'var(--on-surface)' }}
            aria-label={screenLabel(call.sharingScreen)}
            aria-pressed={call.sharingScreen}
            disabled={call.screenBlockedReason !== null}
            title={call.screenBlockedReason ?? screenLabel(call.sharingScreen)}>
            {call.sharingScreen ? <ScreenShareOff size={18} /> : <ScreenShare size={18} />}
          </button>
        )}

        <button type="button" onClick={call.onLeave}
          className="p-2.5 rounded-full transition-colors hover:opacity-90"
          style={{ background: 'var(--danger-fill)', color: 'var(--on-primary-container)' }}
          aria-label="Leave huddle"
          title="Leave huddle">
          <PhoneOff size={18} />
        </button>
      </div>
    </div>
  );
}

// ═══ Participant Avatar with Speaking Ring ═══

function ParticipantDot({
  name, avatarUrl, muted, speaking, size = 24, fontSize = 11, silent,
}: {
  name?: string;
  avatarUrl?: string | null;
  muted?: boolean;
  speaking?: boolean;
  size?: number;
  fontSize?: number;
  /** What it stands in already says all of this. */
  silent?: boolean;
}) {
  return (
    <PersonAvatar
      name={name}
      avatarUrl={avatarUrl}
      size={size}
      fontSize={fontSize}
      className="border-2 transition-shadow"
      style={{
        borderColor: 'var(--surface-container)',
        boxShadow: speaking ? '0 0 0 3px var(--status-green)' : 'none',
        opacity: muted ? 0.6 : 1,
        transitionDuration: '200ms',
      }}
      title={silent ? undefined : `${name || 'User'}${muted ? ' (muted)' : ''}${speaking ? ' (speaking)' : ''}`}
    />
  );
}
