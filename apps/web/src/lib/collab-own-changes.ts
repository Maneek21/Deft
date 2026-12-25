// What a document's page keeps for the live-editing server's sake
// (apps/api/src/collab/replaced-blocks.ts): its own latest changes.
//
// When a connection died unnoticed, what the page sent since is lost. The
// server then asks for what it doesn't have, and the page's answer is one
// change with everything it ever saw deleted, which doesn't tell what the
// page knew when it replaced a block. So the page keeps its latest changes as
// it made them, and when a block was replaced or taken away in those that the
// server doesn't have, sends them again right before it answers. A change the
// server had already does nothing there.
import type { HocuspocusProvider, onMessageParameters } from '@hocuspocus/provider';
import * as Y from 'yjs';

/** The page's latest changes that are kept: this many, and this many bytes. */
export const KEPT_CHANGES = 20_000;
export const KEPT_BYTES = 2_000_000;

/** Hocuspocus's Sync frames, and among them a request with a state vector. */
const SYNC = 0;
const REQUEST = 0;

export type OwnChanges = {
  /**
   * The page's changes that a server with the state vector `has` lacks, in order, when a block was replaced or taken
   * away in them; none otherwise, or when they aren't all kept. Those between two such changes are one.
   */
  missing(has: Uint8Array): Uint8Array[];
  destroy(): void;
};

/** Follows `ydoc`. `isRemote` tells the origins of changes that came from the server. */
export function followOwnChanges(ydoc: Y.Doc, isRemote: (origin: unknown) => boolean): OwnChanges {
  let kept: Array<{ update: Uint8Array; client: number; from: number; to: number; replaces: boolean }> = [];
  let replaces = false;
  let bytes = 0;

  const onTransaction = (transaction: Y.Transaction) => {
    replaces = false;
    // Yjs forgets right after this what a deleted item was.
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      const type = (struct as { content?: { type?: { nodeName?: string } } }).content?.type;
      if (type?.nodeName) replaces = true;
    });
  };
  const onUpdate = (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (isRemote(origin)) return;
    const client = ydoc.clientID;
    kept.push({ update, client, from: transaction.beforeState.get(client) ?? 0, to: transaction.afterState.get(client) ?? 0, replaces });
    bytes += update.byteLength;
    if (kept.length <= KEPT_CHANGES && bytes <= KEPT_BYTES) return;
    // Down to three quarters, so that this isn't done for every change.
    let count = 0;
    while (kept.length - count > KEPT_CHANGES * 0.75 || bytes > KEPT_BYTES * 0.75) bytes -= kept[count++]!.update.byteLength;
    kept.splice(0, count);
  };
  ydoc.on('afterTransaction', onTransaction);
  ydoc.on('update', onUpdate);

  return {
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

/** Does all this for the document of `provider`, while its page may write. Returns what ends it. */
export function keepOwnChanges(provider: HocuspocusProvider): () => void {
  let own: OwnChanges | null = null;
  const forget = () => {
    own?.destroy();
    own = null;
  };
  // Only the server says whether the page may write, and it may say something else on the next connection.
  const onAuthenticated = () => {
    if (provider.authorizedScope === 'readonly') forget(); else own ??= followOwnChanges(provider.document, (origin) => origin === provider);
  };
  const onMessage = ({ message }: onMessageParameters) => {
    if (!own) return;
    // The server's request for what it doesn't have, which comes before what the page misses.
    message.readVarString();
    if (message.readVarUint() !== SYNC || message.readVarUint() !== REQUEST) return;
    for (const update of own.missing(message.readVarUint8Array())) provider.documentUpdateHandler(update, null);
  };
  provider.on('authenticated', onAuthenticated);
  provider.on('message', onMessage);
  return () => {
    provider.off('authenticated', onAuthenticated);
    provider.off('message', onMessage);
    forget();
  };
}
