// The live connection of an open document or sheet, and what becomes of it when its page closes.
//
// A change the server has not confirmed is only in this tab. The page that made it can close at any time without the
// tab closing: a link in the side menu, Back, the command menu, a notice. So a connection that still has such a change
// outlives its page. It goes on reconnecting by itself and is closed once the server has confirmed; opening the document
// again before that takes the same connection, with the text in it. Only closing or reloading the tab would lose the
// text, so that asks first, whichever page is on screen.
//
// Nothing is kept once the document can't be saved to: access was lost, the document is too large, the role is
// read-only, or the person signed out.

import type * as Y from 'yjs';
import { api, hasStoredSessionChanged } from './api';
import { createDocumentProvider, type CollabStatus, type DocumentProviderSeams } from './collab-provider';

export type DocumentSession = {
  provider: ReturnType<typeof createDocumentProvider>['provider'];
  ydoc: Y.Doc;
  readonly status: CollabStatus;
  /** It has been live at least once. */
  readonly everLive: boolean;
  /** The server takes no changes on this connection. */
  readonly readOnlyScope: boolean;
  /** The page closes: the connection goes with it, or stays until the server has every change. */
  release(): void;
};

type Held = { key: string; session: DocumentSession; adopt(onStatus: (status: CollabStatus) => void): void; close(): void };

const kept = new Set<Held>();

const keyOf = (scope: string | null, documentId: string) => `${scope ?? ''}\n${documentId}`;

/** Opens a document's live connection, or takes back the one that stayed open for it. */
export function openDocumentSession(i: {
  scope: string | null; documentId: string; onStatus: (status: CollabStatus) => void; seams?: DocumentProviderSeams;
}): DocumentSession {
  const key = keyOf(i.scope, i.documentId);
  for (const held of kept) {
    if (held.key !== key) continue;
    held.adopt(i.onStatus);
    return held.session;
  }

  const openedBy = api.getAccessToken();
  let listener: ((status: CollabStatus) => void) | null = i.onStatus;
  let status: CollabStatus = 'connecting';
  let everLive = false;
  let readOnlyScope = false;
  let changed = false;
  let closed = false;

  const connection = createDocumentProvider({ documentId: i.documentId, seams: i.seams, onStatus: (next) => {
    status = next;
    if (next === 'live') {
      everLive = true;
      readOnlyScope = connection.provider.authorizedScope === 'readonly';
    }
    listener?.(next);
    settle();
  } });
  const { provider, ydoc } = connection;

  // The status can't tell whether a change is confirmed (it still says live for half a minute after the connection is
  // gone), and neither can the provider's count alone: every new connection starts it at one, changes or not.
  const onUpdate = (_update: Uint8Array, origin: unknown) => { if (origin !== provider && everLive && !readOnlyScope) changed = true; };
  const onCount = ({ number }: { number: number }) => {
    if (number !== 0) return;
    changed = false;
    settle();
  };
  const unconfirmed = () => changed && !readOnlyScope && status !== 'no_access' && status !== 'too_large' && !hasStoredSessionChanged(openedBy);
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (unconfirmed()) { event.preventDefault(); event.returnValue = ''; }
  };
  ydoc.on('update', onUpdate);
  provider.on('unsyncedChanges', onCount);
  window.addEventListener('beforeunload', onBeforeUnload);

  const close = () => {
    if (closed) return;
    closed = true;
    kept.delete(held);
    ydoc.off('update', onUpdate);
    provider.off('unsyncedChanges', onCount);
    window.removeEventListener('beforeunload', onBeforeUnload);
    connection.destroy();
  };
  /** With no page left, the connection closes as soon as nothing waits. Not inside the provider's own event. */
  const settle = () => {
    if (listener || closed || unconfirmed()) return;
    setTimeout(() => { if (!listener && !unconfirmed()) close(); }, 0);
  };

  const held: Held = {
    key,
    close,
    adopt(onStatus) {
      kept.delete(held);
      listener = onStatus;
      // Not at its next turn, which can be a while off: the person is back at the document.
      if (status !== 'live' && status !== 'connecting') connection.retry();
    },
    session: {
      provider,
      ydoc,
      get status() { return status; },
      get everLive() { return everLive; },
      get readOnlyScope() { return readOnlyScope; },
      release() {
        listener = null;
        if (unconfirmed()) kept.add(held);
        else close();
      },
    },
  };
  return held.session;
}

/** Access to the document is gone: nothing of it stays in this tab. */
export function dropDocumentSession(scope: string | null, documentId: string): void {
  const key = keyOf(scope, documentId);
  for (const held of [...kept]) if (held.key === key) held.close();
}
