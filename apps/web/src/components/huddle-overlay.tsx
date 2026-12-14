'use client';

import { useEffect, useRef } from 'react';
import { Mic, MicOff, PhoneOff, ChevronUp, ChevronDown, Video, VideoOff } from 'lucide-react';
import { useChatContext } from '@/lib/chat-context';
import {
  callStatusText,
  HUDDLE_CANT_CONNECT_HELP,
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
};

type ViewProps = OverlayProps & { spaceName: string; orgMembers: HuddleMember[] };

/** What every view needs to draw the call: status, camera and video, already worked out once. */
type CallView = {
  spaceName: string;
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
  videoFor: (userId: string) => MediaStream | null;
  anyVideo: boolean;
  onToggleMute: () => void;
  onToggleCamera: () => void;
  onLeave: () => void;
};

export function HuddleOverlay(props: OverlayProps) {
  const { spaces, orgMembers } = useChatContext();
  const space = spaces.find(s => s.id === props.spaceId);
  return <HuddleOverlayView {...props} spaceName={space?.name || 'Huddle'} orgMembers={orgMembers} />;
}

export function HuddleOverlayView({
  spaceName, orgMembers, participants: roster, muted, duration, expanded, speakingMap, connection, selfUserId,
  cameraOn, localVideo, remoteVideos, onToggleMute, onToggleExpanded, onLeave, onToggleCamera,
}: ViewProps) {
  // The server lists each person once; a stale or out-of-order roster still gets one tile (and one React key) each.
  const participants = roster.filter((p, i) => roster.findIndex(q => q.user_id === p.user_id) === i);
  const videoFor = (userId: string): MediaStream | null => {
    if (userId === selfUserId) return cameraOn ? localVideo : null;
    return remoteVideos.get(userId) ?? null;
  };
  const call: CallView = {
    spaceName, participants, orgMembers, speakingMap, muted, duration, connection, selfUserId, cameraOn,
    // Turning the camera off is always allowed; turning it on is for calls of up to four.
    cameraBlockedReason: !cameraOn && !videoAllowed(participants.length) ? videoLimitMessage(participants.length) : null,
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
            className="md:hidden fixed inset-0 z-[59] bg-black/50 backdrop-blur-sm motion-safe:animate-[fade-in_150ms_ease-out]"
            onClick={onToggleExpanded}
            aria-hidden
          />

          {/* Mobile sheet — slides up from bottom, ~75vh tall (taller with video) */}
          <div
            ref={sheet}
            data-huddle-view="sheet-phone"
            className="md:hidden fixed left-0 right-0 bottom-0 z-[61] rounded-t-2xl flex flex-col motion-safe:animate-[huddleSlideUp_200ms_cubic-bezier(0.16,1,0.3,1)]"
            style={{
              background: 'var(--surface-container-highest, #1e1e2e)',
              maxHeight: call.anyVideo ? '90dvh' : '75dvh',
              paddingBottom: 'max(env(safe-area-inset-bottom), 8px)',
              boxShadow: '0 -16px 48px rgba(0,0,0,0.5)',
            }}
            role="dialog"
            aria-modal="true"
            aria-label={`Huddle in #${spaceName}`}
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
          className="hidden md:block fixed right-4 z-[60] overflow-y-auto rounded-xl"
          // --call-room is the strip's height with 8px on either side.
          style={{ bottom: `calc(${CALL_BOTTOM} + var(--call-room, 64px) - 8px)`, maxHeight: `calc(100dvh - ${CALL_BOTTOM} - var(--call-room, 64px) - 8px)`, boxShadow: '0 16px 48px rgba(0,0,0,0.4)' }}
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
          <CompactBarMobile call={call} onToggleExpanded={onToggleExpanded} />
        </div>
      )}

      <div ref={laptopStrip} data-huddle-view="compact-laptop" className="hidden md:block fixed right-4 z-[60]" style={{ bottom: CALL_BOTTOM }}>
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
  alone: '#22c55e',
  connected: '#22c55e',
  connecting: '#f59e0b',
  failed: '#ef4444',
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
      style={{ color: failed ? '#ef4444' : 'var(--text-tertiary, #888)', fontWeight: failed ? 600 : undefined }}
    >
      {callStatusText(call.connection, call.duration, call.participants.length)}
    </div>
  );
}

function CantConnectHelp({ call }: { call: CallView }) {
  if (call.connection !== 'failed') return null;
  return (
    <p className="px-4 py-2 text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
      {HUDDLE_CANT_CONNECT_HELP}
    </p>
  );
}

// ═══ Video ═══

function VideoView({ stream, mirrored, label }: { stream: MediaStream; mirrored: boolean; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    el.play().catch(() => {});
    return () => { if (el.srcObject === stream) el.srcObject = null; };
  }, [stream]);
  // Muted: the call's sound plays through the hook's audio elements, never twice.
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      data-huddle-video={label}
      className="absolute inset-0 w-full h-full object-cover"
      style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
    />
  );
}

/** Tiles for a call with video: each person's camera, or their avatar while it's off. */
function VideoGrid({ call, aspect }: { call: CallView; aspect: 'portrait' | 'landscape' }) {
  return (
    <div data-huddle-grid="video" className="grid grid-cols-2 gap-2">
      {call.participants.map((p) => {
        const member = call.orgMembers.find(m => m.id === p.user_id);
        const name = member?.name || p.user_name || 'User';
        const isSelf = p.user_id === call.selfUserId;
        const stream = call.videoFor(p.user_id);
        const speaking = call.speakingMap.get(p.user_id);
        const label = `${name}${isSelf ? ' (you)' : ''}, camera ${stream ? 'on' : 'off'}${p.muted ? ', muted' : ''}`;
        return (
          <div
            key={p.user_id}
            role="group"
            aria-label={label}
            className={`relative overflow-hidden rounded-lg ${aspect === 'portrait' ? 'aspect-[3/4]' : 'aspect-video'}`}
            style={{
              background: 'var(--surface-container-low, #111)',
              boxShadow: speaking ? 'inset 0 0 0 3px #22c55e' : undefined,
            }}
          >
            {stream ? (
              <VideoView stream={stream} mirrored={isSelf} label={isSelf ? 'self' : p.user_id} />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center">
                <ParticipantDot name={name} avatarUrl={member?.avatar_url} muted={p.muted} speaking={speaking} size={48} fontSize={16} silent />
              </div>
            )}
            <div className="absolute left-1.5 bottom-1.5 right-1.5 flex items-center gap-1 min-w-0" aria-hidden>
              <span className="text-[11px] font-medium truncate px-1.5 py-0.5 rounded"
                style={{ background: 'rgba(0,0,0,0.55)', color: 'white' }}>
                {isSelf ? 'You' : name.split(' ')[0]}
              </span>
              {p.muted && (
                <span className="flex items-center justify-center w-5 h-5 rounded-full flex-shrink-0" style={{ background: '#ef4444' }}>
                  <MicOff size={11} color="white" />
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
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
        background: 'var(--surface-container-highest, #1e1e2e)',
        border: '1px solid var(--border-default)',
        boxShadow: '0 4px 24px rgba(0,0,0,0.35)',
      }}
    >
      {/* Tappable info area — expands the sheet */}
      <button
        type="button"
        onClick={onToggleExpanded}
        aria-label={`Open huddle in ${call.spaceName}`}
        className="flex items-center gap-2 flex-1 min-w-0 min-h-[44px] text-left"
      >
        <StatusDot connection={call.connection} size={10} />

        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-semibold truncate" style={{ color: 'var(--text-primary, #e0e0e0)' }}>
            #{call.spaceName}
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
              style={{ background: 'var(--surface-container-low)', color: 'var(--text-tertiary)', borderColor: 'var(--surface-container-highest, #1e1e2e)' }}>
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
        style={{ background: muted ? '#ef4444' : 'var(--surface-container-low)', color: muted ? 'white' : 'var(--text-primary)' }}
      >
        {muted ? <MicOff size={18} /> : <Mic size={18} />}
      </button>

      {/* Leave — 44x44, red, prominent */}
      <button
        type="button"
        onClick={call.onLeave}
        aria-label="Leave huddle"
        className="flex items-center justify-center min-w-[44px] min-h-[44px] rounded-full flex-shrink-0 transition-opacity hover:opacity-90"
        style={{ background: '#ef4444', color: 'white' }}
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
            <div className="text-[15px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              #{call.spaceName}
            </div>
            <StatusLine call={call} className="text-[12px]" />
          </div>
        </div>

        <button
          onClick={onMinimize}
          aria-label="Minimize huddle"
          className="flex items-center justify-center min-w-[44px] min-h-[44px] rounded-md flex-shrink-0"
          style={{ color: 'var(--text-tertiary)' }}
        >
          <ChevronDown size={20} />
        </button>
      </div>

      <CantConnectHelp call={call} />

      {/* Participants — video tiles when anyone's camera is on, else the avatar grid */}
      {call.anyVideo ? (
        <div className="flex-1 overflow-y-auto px-3 py-2">
          <VideoGrid call={call} aspect="portrait" />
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
                      style={{ background: '#ef4444', borderColor: 'var(--surface-container-highest, #1e1e2e)' }}>
                      <MicOff size={12} color="white" />
                    </div>
                  )}
                </div>
                {/* The avatar says the whole name, muted and speaking. */}
                <span aria-hidden className="text-[12px] truncate max-w-full text-center font-medium"
                  style={{ color: speaking ? '#22c55e' : 'var(--text-primary)' }}>
                  {name.split(' ')[0]}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {call.cameraBlockedReason && (
        <p className="px-4 pb-1 text-[11px] text-center flex-shrink-0" style={{ color: 'var(--text-tertiary)' }}>
          {call.cameraBlockedReason}
        </p>
      )}

      {/* Bottom controls bar — labeled 64px tiles + prominent red Leave */}
      <div className="flex items-center justify-around px-2 py-3 flex-shrink-0"
        style={{ borderTop: '1px solid var(--border-default)' }}>
        <ControlTile
          icon={muted ? <MicOff size={20} /> : <Mic size={20} />}
          label={muted ? 'Unmute' : 'Mute'}
          onClick={call.onToggleMute}
          active={muted}
          activeBg="#ef4444"
          activeColor="white"
        />
        <ControlTile
          icon={cameraOn ? <Video size={20} /> : <VideoOff size={20} />}
          label="Camera"
          ariaLabel={cameraLabel(cameraOn)}
          pressed={cameraOn}
          title={call.cameraBlockedReason ?? undefined}
          onClick={call.onToggleCamera}
          active={cameraOn}
          activeBg="#22c55e"
          activeColor="white"
          disabled={call.cameraBlockedReason !== null}
        />
        <ControlTile
          icon={<PhoneOff size={20} />}
          label="Leave"
          ariaLabel="Leave huddle"
          onClick={call.onLeave}
          activeBg="#ef4444"
          activeColor="white"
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
          color: isActive ? activeColor : 'var(--text-primary)',
        }}
      >
        {icon}
      </div>
      <span className="text-[11px] font-medium" style={{ color: isActive ? activeColor : 'var(--text-secondary)' }}>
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
      className="flex w-[360px] items-center gap-2 px-3 py-2 rounded-xl cursor-pointer select-none pointer-coarse:w-[440px]"
      style={{
        background: 'var(--surface-container-highest, #1e1e2e)',
        border: '1px solid var(--border-default)',
        boxShadow: '0 8px 32px rgba(0,0,0,0.3)',
      }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        onToggleExpanded();
      }}
    >
      <StatusDot connection={call.connection} size={8} />

      <div className="flex-1 min-w-0">
        <div className="text-[11px] font-semibold truncate" style={{ color: 'var(--text-primary, #e0e0e0)' }}>
          #{call.spaceName}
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
            style={{ background: 'var(--surface-container-low)', color: 'var(--text-tertiary)', borderColor: 'var(--surface-container-highest, #1e1e2e)' }}>
            +{participants.length - 3}
          </div>
        )}
      </div>

      <button type="button" onClick={call.onToggleMute}
        className="deft-control flex items-center justify-center p-1.5 rounded-full transition-colors flex-shrink-0"
        style={{ background: muted ? '#ef4444' : 'var(--surface-container-low)', color: muted ? 'white' : 'var(--text-primary)' }}
        aria-label={muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'}
        title={muted ? 'Unmute' : 'Mute'}>
        {muted ? <MicOff size={13} /> : <Mic size={13} />}
      </button>

      <button type="button" onClick={call.onToggleCamera}
        className="deft-control flex items-center justify-center p-1.5 rounded-full transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
        style={{ background: cameraOn ? '#22c55e' : 'var(--surface-container-low)', color: cameraOn ? 'white' : 'var(--text-primary)' }}
        aria-label={cameraLabel(cameraOn)}
        aria-pressed={cameraOn}
        disabled={call.cameraBlockedReason !== null}
        title={call.cameraBlockedReason ?? cameraLabel(cameraOn)}>
        {cameraOn ? <Video size={13} /> : <VideoOff size={13} />}
      </button>

      <button type="button" onClick={onToggleExpanded}
        className="deft-control flex items-center justify-center p-1 rounded-full flex-shrink-0"
        style={{ color: 'var(--text-tertiary)' }}
        aria-label={expanded ? 'Minimize huddle' : 'Expand huddle'}
        title={expanded ? 'Minimize' : 'Expand'}>
        {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
      </button>

      <button type="button" onClick={call.onLeave}
        className="deft-control flex items-center justify-center p-1.5 rounded-full flex-shrink-0 transition-opacity hover:opacity-90"
        style={{ background: '#ef4444', color: 'white' }}
        aria-label="Leave huddle"
        title="Leave huddle">
        <PhoneOff size={13} />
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
        background: 'var(--surface-container-highest, #1e1e2e)',
        border: '1px solid var(--border-default)',
        width: call.anyVideo ? 400 : 320,
      }}
    >
      <div className="flex items-center justify-between px-4 py-3"
        style={{ borderBottom: '1px solid var(--border-default)' }}>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <StatusDot connection={call.connection} size={8} />
            <span className="text-[13px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              #{call.spaceName}
            </span>
            <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'rgba(34,197,94,0.15)', color: '#22c55e' }}>
              Huddle
            </span>
          </div>
          <StatusLine call={call} className="text-[11px] mt-0.5 ml-4" />
        </div>
        <button type="button" onClick={onMinimize} className="p-1.5 rounded-md hover:opacity-70"
          aria-label="Minimize huddle"
          style={{ color: 'var(--text-tertiary)' }} title="Minimize">
          <ChevronDown size={16} />
        </button>
      </div>

      <CantConnectHelp call={call} />

      {call.anyVideo ? (
        <div className="p-3 max-h-[360px] overflow-y-auto">
          <VideoGrid call={call} aspect="landscape" />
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
                      style={{ background: '#ef4444' }}>
                      <MicOff size={9} color="white" />
                    </div>
                  )}
                </div>
                <span aria-hidden className="text-[11px] truncate max-w-[72px] text-center"
                  style={{ color: speaking ? '#22c55e' : 'var(--text-secondary)' }}>
                  {name.split(' ')[0]}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {call.cameraBlockedReason && (
        <p className="px-4 pb-2 text-[11px] text-center" style={{ color: 'var(--text-tertiary)' }}>
          {call.cameraBlockedReason}
        </p>
      )}

      <div className="flex items-center justify-center gap-3 px-4 py-3"
        style={{ borderTop: '1px solid var(--border-default)' }}>
        <button type="button" onClick={call.onToggleMute}
          className="p-2.5 rounded-full transition-colors"
          style={{ background: muted ? '#ef4444' : 'var(--surface-container-low)', color: muted ? 'white' : 'var(--text-primary)' }}
          aria-label={muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'}
          title={muted ? 'Unmute' : 'Mute'}>
          {muted ? <MicOff size={18} /> : <Mic size={18} />}
        </button>

        <button type="button" onClick={call.onToggleCamera}
          className="p-2.5 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ background: cameraOn ? '#22c55e' : 'var(--surface-container-low)', color: cameraOn ? 'white' : 'var(--text-primary)' }}
          aria-label={cameraLabel(cameraOn)}
          aria-pressed={cameraOn}
          disabled={call.cameraBlockedReason !== null}
          title={call.cameraBlockedReason ?? cameraLabel(cameraOn)}>
          {cameraOn ? <Video size={18} /> : <VideoOff size={18} />}
        </button>

        <button type="button" onClick={call.onLeave}
          className="p-2.5 rounded-full transition-colors hover:opacity-90"
          style={{ background: '#ef4444', color: 'white' }}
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
        borderColor: 'var(--surface-container-highest, #1e1e2e)',
        boxShadow: speaking ? '0 0 0 3px #22c55e' : 'none',
        opacity: muted ? 0.6 : 1,
        transitionDuration: '200ms',
      }}
      title={silent ? undefined : `${name || 'User'}${muted ? ' (muted)' : ''}${speaking ? ' (speaking)' : ''}`}
    />
  );
}
