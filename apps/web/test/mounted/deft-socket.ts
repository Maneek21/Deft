/**
 * Socket boundary for the mounted chat tests. `getSocket` returns an in-memory
 * emitter so tests can deliver server events without a live Deft API.
 */
import { disconnectSocket as endConnection } from '../../src/lib/socket';
export * from '../../src/lib/socket';

type Listener = (...args: unknown[]) => void;

/** Closed by disconnectSocket until the next getSocket: then nothing the server says is heard. */
let closed = false;
const listeners = new Map<string, Set<Listener>>();
const emitted: Array<{ event: string; args: unknown[] }> = [];

const socket = {
  // A test sets this before the page's script runs, for a page that opens without a connection.
  connected: typeof window === 'undefined' || !window.__deftOffline,
  on(event: string, listener: Listener) {
    const bucket = listeners.get(event) ?? new Set<Listener>();
    bucket.add(listener);
    listeners.set(event, bucket);
    return socket;
  },
  off(event: string, listener?: Listener) {
    // As Socket.IO: without a listener, every one for the event goes.
    if (listener) listeners.get(event)?.delete(listener);
    else listeners.delete(event);
    return socket;
  },
  emit(event: string, ...args: unknown[]) {
    emitted.push({ event, args });
    // The server answers a request that asks for an answer.
    for (const arg of args) if (typeof arg === 'function') queueMicrotask(() => arg());
    return socket;
  },
  removeAllListeners() {
    listeners.clear();
    return socket;
  },
};

export function getSocket(token?: string) {
  closed = false;
  if (typeof window !== 'undefined') window.__deftSocketToken = token;
  return socket;
}

/** As Socket.IO: the listeners hear at once that it is closed. The next one opens as this one was. */
export function disconnectSocket() {
  endConnection();
  if (closed || typeof window === 'undefined' || window.__deftSocketToken === undefined) return;
  const { connected } = socket;
  if (connected) deliver('disconnect', 'io client disconnect');
  socket.connected = connected;
  window.__deftSocketToken = undefined;
  closed = true;
}

export function deliver(event: string, payload?: unknown) {
  if (closed) return;
  // Mirror Socket.IO: `connected` flips before the event's listeners run.
  if (event === 'disconnect') socket.connected = false;
  if (event === 'connect') socket.connected = true;
  for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
}

export function emittedEvents() {
  return emitted.map(entry => entry.event);
}

declare global {
  interface Window {
    __deftDeliver?: typeof deliver;
    __deftEmitted?: typeof emittedEvents;
    __deftSocket?: typeof socket;
    __deftSocketToken?: string;
    __deftOffline?: boolean;
  }
}

if (typeof window !== 'undefined') {
  window.__deftDeliver = deliver;
  window.__deftEmitted = emittedEvents;
  window.__deftSocket = socket;
}
