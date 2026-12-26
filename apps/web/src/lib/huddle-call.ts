// What a call shows while it connects or when it can't, and the camera rules for video calls.
// Pure: the hook (hooks/use-huddle.ts) feeds it peer events and the overlay renders the answers.

/** How long a call may try to reach the others before it says it can't connect. A later connection still clears it. */
export const HUDDLE_CONNECT_TIMEOUT_MS = 20_000;
/** Video is peer-to-peer: each person sends their camera to everyone else, so it stays small. */
export const HUDDLE_VIDEO_MAX_PEOPLE = 4;

export type PeerLinkStatus = 'connecting' | 'connected' | 'failed';
export type PeerLink = { status: PeerLinkStatus; since: number };
export type CallConnection = 'alone' | 'connecting' | 'connected' | 'failed';

export const HUDDLE_CANT_CONNECT_HELP =
  "The call couldn't reach the others. Your network may be blocking calls. Leave, then try again or switch networks.";
export const HUDDLE_CAMERA_UNSUPPORTED = 'Video is not supported by this browser.';
export const HUDDLE_VIDEO_TURNED_OFF =
  `Your camera was turned off because video works in calls of up to ${HUDDLE_VIDEO_MAX_PEOPLE} people.`;

/** One peer's state, with the timeout applied. No peer yet counts as trying since you joined. */
export function peerLinkState(link: PeerLink | undefined, now: number, joinedAt: number): PeerLinkStatus {
  if (link?.status === 'connected' || link?.status === 'failed') return link.status;
  const since = link?.since ?? joinedAt;
  return now - since >= HUDDLE_CONNECT_TIMEOUT_MS ? 'failed' : 'connecting';
}

export function callConnection(input: {
  selfId: string | null;
  participants: ReadonlyArray<{ user_id: string }>;
  links: ReadonlyMap<string, PeerLink>;
  joinedAt: number;
  now: number;
}): CallConnection {
  // Without knowing who you are, keep the timer rather than guess.
  if (!input.selfId) return 'connected';
  const others = input.participants.filter((p) => p.user_id !== input.selfId);
  if (others.length === 0) return 'alone';
  const states = others.map((p) => peerLinkState(input.links.get(p.user_id), input.now, input.joinedAt));
  if (states.includes('connected')) return 'connected';
  return states.every((s) => s === 'failed') ? 'failed' : 'connecting';
}

export function formatCallDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function callStatusText(connection: CallConnection, duration: number, people: number): string {
  if (connection === 'connecting') return 'Connecting…';
  if (connection === 'failed') return "Can't connect";
  return `${formatCallDuration(duration)} · ${people} ${people === 1 ? 'person' : 'people'}`;
}

export function cameraErrorMessage(name: string): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access is blocked. Allow the camera for this site in your browser settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found. Connect one and try again.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Your camera could not start. It may be in use by another app: close that app and try again.';
    default:
      return 'Deft could not turn on your camera. Try again.';
  }
}

export function videoAllowed(people: number): boolean {
  return people <= HUDDLE_VIDEO_MAX_PEOPLE;
}

export function videoLimitMessage(people: number): string {
  return `Video works in calls of up to ${HUDDLE_VIDEO_MAX_PEOPLE} people. This call has ${people}.`;
}

/** Added to videoLimitMessage where the browser can share a screen. */
export const SCREEN_LIMIT_NOTE = 'The same goes for sharing your screen.';
export const SCREEN_TURNED_OFF =
  `Your screen is no longer shared because sharing works in calls of up to ${HUDDLE_VIDEO_MAX_PEOPLE} people.`;
export const SCREEN_FAILED = 'Deft could not share your screen. Try again.';
export const SCREEN_NO_PICTURE = 'Your browser gave no picture of what you chose. Try again, or choose something else.';
export const SCREEN_END_UNKNOWN =
  "Your screen is no longer sent, but Deft couldn't tell the others yet. Until it can, they don't see your camera. To try again, turn your camera off and on.";
export const SCREEN_ENDING_NOTE = 'You can turn on your camera in a moment.';

/** What to say when the browser gives no screen; null when the person closed the chooser. */
export function screenErrorMessage(name: string, message: string): string | null {
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    // Chrome's words for "Cancel". Firefox and Safari use one text for that and for every refusal.
    if (/^permission denied( by user)?\.?$/i.test(message.trim())) return null;
    if (/by system/i.test(message)) {
      return "Your computer doesn't let this browser record the screen. Allow it in your system settings, then try again.";
    }
    if (/policy/i.test(message)) return 'Screen sharing is not allowed on this page. Ask whoever runs your Deft.';
    return 'Nothing was chosen, or your browser or computer did not allow it.';
  }
  if (name === 'NotFoundError') {
    return 'Your browser found no screen to share. Check in your system settings that it may record the screen, then try again.';
  }
  return SCREEN_FAILED;
}

/** The first word of a name, whatever spaces stand around it. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || 'User';
}

type VideoTrackLike = { readyState: string; muted: boolean; enabled: boolean };

/** True when a stream carries a video track that is playing: live, enabled and receiving (not muted). */
export function hasLiveVideo(stream: { getVideoTracks(): VideoTrackLike[] } | null | undefined): boolean {
  if (!stream) return false;
  return stream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted && t.enabled);
}

/** The error toast's title: a camera or screen problem leaves the call running, so it is not "Huddle unavailable". */
export function huddleErrorTitle(source: 'microphone' | 'camera' | 'screen' | 'connection' | 'server' | 'state'): string {
  if (source === 'screen') return 'Screen not shared';
  return source === 'camera' ? 'Camera unavailable' : 'Huddle unavailable';
}

/**
 * Where an invitation's huddle is: "#launch" for a channel, "Nadia, Kai and Mei" for a group message. Nothing for a
 * direct message, where who started it says it all, nor for a place this screen does not have in its list.
 */
export function huddlePlace(ring: { space_id: string; space_name: string }, spaces: ReadonlyArray<{ id: string; type: string }>): string | null {
  const type = spaces.find((space) => space.id === ring.space_id)?.type;
  if (type === 'public' || type === 'private') return `#${ring.space_name}`;
  if (type !== 'group_dm') return null;
  const people = ring.space_name.split(',').map((name) => name.trim()).filter(Boolean);
  if (people.length < 2) return ring.space_name;
  const first = people.map((name) => name.split(/\s+/)[0]);
  return `${first.slice(0, -1).join(', ')} and ${first.at(-1)}`;
}
