// The meeting link of an event (apps/api/src/lib/meeting-link.ts), as its
// button: a web address opens in a new tab and says where it goes; a channel
// opens in Deft.
import type { CalEvent } from './calendar';

const SERVICES: ReadonlyArray<{ label: string; hosts: readonly string[] }> = [
  { label: 'Join Google Meet', hosts: ['meet.google.com'] },
  { label: 'Join Zoom', hosts: ['zoom.us', '.zoom.us', 'zoom.com', '.zoom.com'] },
  { label: 'Join Microsoft Teams', hosts: ['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft', 'teams.microsoft.us'] },
];

/** The address when `value` is nothing but one http or https address; null for anything else. */
export function webAddress(value: unknown): URL | null {
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value.trim())) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

export const channelIdOf = (link: unknown): string | null => {
  const id = typeof link === 'string' ? /^\/chat\?space=([^&#]+)$/.exec(link)?.[1] : undefined;
  try {
    return id ? decodeURIComponent(id) : null;
  } catch {
    return null;
  }
};

/** The form's place for a channel the person can't open: its id is not known to them, so it is kept or replaced, never sent. */
export const CLOSED_CHANNEL = 'closed';

export type MeetingButton =
  | { kind: 'web'; href: string; label: string; site: string | null }
  | { kind: 'channel'; href: string; label: string }
  | { kind: 'closed' };

/** What the event shows for its meeting link; null when it has none that can be opened. */
export function meetingButton(event: Pick<CalEvent, 'metadata' | 'meeting_channel'>): MeetingButton | null {
  const link: unknown = event.metadata?.hangoutLink;
  // The answer names the channel, or says with null that the viewer can't open it (then it has no link).
  if (event.meeting_channel !== undefined || channelIdOf(link)) {
    const channel = event.meeting_channel;
    return channel ? { kind: 'channel', href: `/chat?space=${encodeURIComponent(channel.id)}`, label: `Open #${channel.name || 'channel'}` } : { kind: 'closed' };
  }
  const url = webAddress(link);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  // The whole name of the site: "zoom.us.example.com" is not Zoom.
  const service = SERVICES.find(({ hosts }) => hosts.some((known) => (known.startsWith('.') ? host.endsWith(known) : host === known)));
  return { kind: 'web', href: url.href, label: service?.label ?? 'Open meeting link', site: service ? null : url.host };
}

/** What the form sends for the link: nothing when it is as it was, so an older link stays exactly as stored. */
export function meetingLinkChange(before: { url: string; channel: string }, now: { url: string; channel: string }):
  { meeting_link?: { url: string } | { space_id: string } | null } {
  const url = now.url.trim();
  if (now.channel === before.channel && (now.channel || url === before.url)) return {};
  if (now.channel) return { meeting_link: { space_id: now.channel } };
  return { meeting_link: url ? { url } : null };
}
