// What a document's page keeps and tells for the live-editing server's sake
// (apps/api/src/collab/replaced-blocks.ts).
//
// Its own changes: when a connection died unnoticed, what the page sent since
// is lost. The server then asks for what it doesn't have, and the page's
// answer is one change with everything it ever saw deleted, which doesn't
// tell what the page knew when it replaced a block. So the page keeps its
// latest changes as it made them, and when a block was replaced or taken away
// in those that the server doesn't have, sends them again right before it
// answers. A change the server had already does nothing there.
//
// What it had seen: the editor may use the element of one block for another
// block, and then only this tells whether somebody typed in it as the one or
// as the other. It is sent as the page's state vector: when it connects, when
// it is in sync, before a change of its own that uses an element for another
// block, and after one that arrived.
import type { HocuspocusProvider, onMessageParameters } from '@hocuspocus/provider';
import * as Y from 'yjs';

/** The page's latest changes that are kept: this many, and this many bytes. */
export const KEPT_CHANGES = 20_000;
export const KEPT_BYTES = 2_000_000;

/** Hocuspocus's Sync frames, and among them a request with a state vector. */
const SYNC = 0;
const REQUEST = 0;

export type OwnChanges = {
  /** The connection is gone: what the page has seen stays as it is until the next one. */
  left(): void;
  /** What the page had seen when it made what it hasn't sent: the state vector to tell a server it connects to again. */
  seen(): Uint8Array;
  /** It has heard from the server again. */
  back(): void;
  /**
   * The page's changes that a server with the state vector `has` lacks, in order, when a block was replaced or taken
   * away in them; none otherwise, or when they aren't all kept. Those between two such changes are one.
   */
  missing(has: Uint8Array): Uint8Array[];
  destroy(): void;
};

/** Follows `ydoc`. `isRemote` tells the origins of changes that came from the server. `tellSeen` is called when the server should know. */
export function followOwnChanges(ydoc: Y.Doc, isRemote: (origin: unknown) => boolean, tellSeen: () => void): OwnChanges {
  let kept: Array<{ update: Uint8Array; client: number; from: number; to: number; replaces: boolean }> = [];
  let replaces = false;
  let bytes = 0;
  /** What the page had seen when its connection went. */
  let atLeave: Uint8Array | null = null;

  const onTransaction = (transaction: Y.Transaction) => {
    replaces = false;
    // Yjs forgets right after this what a deleted item was.
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      const type = (struct as { content?: { type?: { nodeName?: string } } }).content?.type;
      if (type?.nodeName) replaces = true;
    });
    for (const [type, keys] of transaction.changed as Map<Y.AbstractType<unknown>, Set<string | null>>) {
      const id = keys.has('id') ? type._map.get('id') : undefined;
      // Another id in place of the one it had, or none.
      if (id && (id.deleted || id.left)) {
        replaces = true;
        tellSeen();
        return;
      }
    }
  };
  const onUpdate = (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (isRemote(origin)) return;
    const client = ydoc.clientID;
    kept.push({ update, client, from: transaction.beforeState.get(client) ?? 0, to: transaction.afterState.get(client) ?? 0, replaces });
    bytes += update.byteLength;
    if (kept.length <= KEPT_CHANGES && bytes <= KEPT_BYTES) return;
    // A quarter at once.
    const dropped = kept.splice(0, Math.max(1, Math.floor(kept.length / 4)));
    for (const one of dropped) bytes -= one.update.byteLength;
  };
  ydoc.on('afterTransaction', onTransaction);
  ydoc.on('update', onUpdate);

  return {
    left() { atLeave ??= Y.encodeStateVector(ydoc); },
    seen: () => atLeave ?? Y.encodeStateVector(ydoc),
    back() { atLeave = null; },
    missing(has) {
      const clocks = Y.decodeStateVector(has);
      // Everything after the last change the server surely has; a change that only deletes says nothing itself.
      const last = kept.findLastIndex(({ client, from, to }) => to > from && to <= (clocks.get(client) ?? 0));
      const missing = kept.slice(last + 1);
      const first = missing.find(({ from, to }) => to > from);
      if (last < 0 && first && first.from > (clocks.get(first.client) ?? 0)) return [];
      if (!missing.some((one) => one.replaces)) return [];
      // What lies between two such changes goes as one.
      const parts: Array<{ updates: Uint8Array[]; replaces: boolean }> = [];
      for (const { update, replaces: isAlone } of missing) {
        const last = parts.at(-1);
        if (last && !isAlone && !last.replaces) last.updates.push(update); else parts.push({ updates: [update], replaces: isAlone });
      }
      return parts.map(({ updates }) => (updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates)));
    },
    destroy() {
      ydoc.off('afterTransaction', onTransaction);
      ydoc.off('update', onUpdate);
      kept = [];
    },
  };
}

/** The payload of the message that tells a state vector. */
export function seenMessage(stateVector: Uint8Array): string {
  let text = '';
  for (const byte of stateVector) text += String.fromCharCode(byte);
  return `seen:${btoa(text)}`;
}

/** Does all this for the document of `provider`. Returns what ends it. */
export function keepOwnChanges(provider: HocuspocusProvider): () => void {
  const tell = () => provider.sendStateless(seenMessage(own.seen()));
  const own = followOwnChanges(provider.document, (origin) => origin === provider, () => {
    // One that arrived: the page is in touch with the server.
    if (provider.isAuthenticated) own.back();
    tell();
  });
  // Right before what waited for the connection is sent.
  provider.on('connect', tell);
  provider.on('synced', () => {
    own.back();
    tell();
  });
  provider.on('close', () => own.left());
  provider.on('message', ({ message }: onMessageParameters) => {
    // The server's request for what it doesn't have, which comes before what the page misses.
    message.readVarString();
    if (message.readVarUint() !== SYNC || message.readVarUint() !== REQUEST || provider.authorizedScope === 'readonly') return;
    const missing = own.missing(message.readVarUint8Array());
    if (missing.length === 0) return;
    tell();
    for (const update of missing) provider.documentUpdateHandler(update, null);
  });
  return () => own.destroy();
}
