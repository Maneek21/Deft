import type SimplePeer from 'simple-peer';
import type { HuddleOverlay } from '@/components/huddle-overlay';
import { loadPartOnce } from './load-part';

// What a call needs once someone joins it: the connection to the others and the
// call's screen. Fetched together before the join is sent, so nobody is in a
// call without the button to leave it. Hearing a call ring needs neither.
type CallParts = { Peer: typeof SimplePeer; Screen: typeof HuddleOverlay };

let parts: CallParts | null = null;

/** The call's parts once loadCallParts has fetched them. */
export const callParts = () => parts;

export const loadCallParts = loadPartOnce(async (): Promise<CallParts> => {
  const [peer, screen] = await Promise.all([import('simple-peer'), import('@/components/huddle-overlay')]);
  parts = { Peer: peer.default, Screen: screen.HuddleOverlay };
  return parts;
});
