// The live connection of an open document or sheet, and what becomes of it when its page closes.
//
// A change the server has not confirmed is only in this tab. The page that made it can close at any time without the
// tab closing: a link in the side menu, Back, the command menu, a notice. So a connection that still has such a change
// outlives its page. It goes on reconnecting by itself and is closed once the server has confirmed; opening the document
// again before that takes the same connection, with the text in it. Only closing or reloading the tab would lose the
// text, so that asks first, whichever page is on screen.
//
// Nothing is kept once the document can't be saved to: access was lost, the document is too large, the role is
// read-only, or the workspace is paused. Then the last changes are lost, and the app says so (lib/lost-changes.ts);
// opening the document again starts from the server. A role that turned read-only, or a pause, is said on the open page too.
// Nor once the person signed out, which asks first (components/log-out-question.tsx): that closes every connection, its page still open or not, and says nothing to
// whoever comes next.

import * as Y from 'yjs';
import { plainWords } from '@deft/doc-schema/live-text';
import { SHEET_CELLS_KEY } from '@deft/sheet-schema';
import { hasStoredSessionChanged } from './api';
import { createDocumentProvider, type CollabStatus, type DocumentProviderSeams } from './collab-provider';
import { sayChangesLost, takeBackLostChanges } from './lost-changes';
import { onSessionEnd } from './session-local-data';
import { onUnsavedAsked } from './unsaved-changes';

export type DocumentSession = {
  provider: ReturnType<typeof createDocumentProvider>['provider'];
  ydoc: Y.Doc;
  readonly status: CollabStatus;
  /** It has been live at least once. */
  readonly everLive: boolean;
  /** The server takes no changes on this connection. */
  readonly readOnlyScope: boolean;
  /** Changes wait that the server has not confirmed. */
  readonly unsaved: boolean;
  /** The document's title, once the page knows it, for what is said when the page is gone. */
  title: string | null;
  /** Reconnects after a workspace pause (`read_only`). Returns false when local unsaved edits require a fresh session. */
  reopen(): boolean;
  /** The page closes: the connection goes with it, or stays until the server has every change. */
  release(): void;
};

/** Why a connection closes: by itself (saved, or never to be), or because access or the person is gone. */
type Closing = 'done' | 'no_access' | 'signed_out';
type Held = {
  key: string; session: DocumentSession;
  /** It has changes that it can still save. */
  readonly unsaved: boolean;
  /** No page has it, and it still has changes it can save. */
  readonly waiting: boolean;
  adopt(onStatus: (status: CollabStatus) => void): void; close(why: Closing): void;
};

/** Every connection not closed yet, with a page or without. */
const open = new Set<Held>();
onSessionEnd(() => { for (const held of [...open]) held.close('signed_out'); });
onUnsavedAsked(() => [...open].filter((held) => held.unsaved).map((held) => ({ kind: 'document', title: held.session.title })));

/** With these the document takes no more changes from this tab. */
const ENDED: ReadonlySet<CollabStatus> = new Set(['no_access', 'too_large', 'read_only']);
/**
 * How long an open page waits before it says that changes are lost: for the server to say whether it had them already, or,
 * once the workspace is paused, for the editor to go away, which writes what was still open in it.
 */
const ANSWER_MS = 2_000;

/** A document's words as plain text, a line for each block. */
function textOf(ydoc: Y.Doc): string {
  const lines: string[] = [''];
  const read = (node: Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) {
        lines[lines.length - 1] += plainWords(child);
      } else if (child instanceof Y.XmlElement) {
        // As the editor itself copies it.
        if (child.nodeName === 'nativeMention') lines[lines.length - 1] += `[[deft:${child.getAttribute('kind')}:${child.getAttribute('id')}]]`;
        else if (lines[lines.length - 1]) lines.push('');
        read(child);
      }
    }
  };
  read(ydoc.getXmlFragment('default'));
  return lines.join('\n').trim();
}

const keyOf = (scope: string | null, documentId: string) => `${scope ?? ''}\n${documentId}`;

/** Opens a document's live connection, or takes back the one that stayed open for it. */
export function openDocumentSession(i: {
  scope: string | null; documentId: string; onStatus: (status: CollabStatus) => void; seams?: DocumentProviderSeams;
}): DocumentSession {
  const key = keyOf(i.scope, i.documentId);
  for (const held of open) {
    if (held.key !== key || !held.waiting) continue;
    held.adopt(i.onStatus);
    return held.session;
  }

  let listener: ((status: CollabStatus) => void) | null = i.onStatus;
  let status: CollabStatus = 'connecting';
  let everLive = false;
  let readOnlyScope = false;
  let changed = false;
  /** The cells of a sheet that `changed` is about. */
  const cells = new Set<string>();
  let closed = false;
  /** Said already, with the page open, that the last changes were not saved. */
  let said = false;
  let answer: ReturnType<typeof setTimeout> | null = null;

  const connection = createDocumentProvider({ documentId: i.documentId, seams: i.seams, onStatus: (next) => {
    // Access that is gone stays gone.
    if (status === 'no_access') return;
    status = next;
    if (next === 'no_access') takeBackLostChanges(key);
    if (next === 'live') {
      everLive = true;
      readOnlyScope = connection.provider.authorizedScope === 'readonly';
      if (!readOnlyScope) said = false;
      // A new connection, a new answer.
      stopAnswer();
    }
    listener?.(next);
    settle();
  } });
  const { provider, ydoc } = connection;

  // The status can't tell whether a change is confirmed (it still says live for half a minute after the connection is
  // gone), and neither can the provider's count alone: every new connection starts it at one, changes or not.
  const onUpdate = (_update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (origin === provider || !everLive || readOnlyScope) return;
    const first = !changed;
    changed = true;
    // The page shows what waits (`unsaved`), also a cell that was written as the sheet closed for lack of room.
    if (first && (status === 'busy' || status === 'crowded')) listener?.(status);
    for (const cell of transaction.changed.get(ydoc.share.get(SHEET_CELLS_KEY)!) ?? []) if (cell !== null) cells.add(cell);
    settle();
  };
  const onCount = ({ number }: { number: number }) => {
    // Without access no answer counts: what was not saved stays so.
    if (number !== 0 || status === 'no_access') return;
    changed = false;
    cells.clear();
    settle();
  };
  const theirs = () => changed && !hasStoredSessionChanged(connection.openedBy());
  const unconfirmed = () => theirs() && !readOnlyScope && !ENDED.has(status);
  /** It can only read now, and the server has yet to say whether it had the last changes already. */
  const unanswered = () => theirs() && readOnlyScope && !said && !ENDED.has(status);
  /** Its page is still open, and the workspace was paused before the server had the last changes. */
  const paused = () => !!listener && status === 'read_only' && theirs() && !said;
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (theirs() && status !== 'no_access' && status !== 'too_large') { event.preventDefault(); event.returnValue = ''; }
  };
  ydoc.on('update', onUpdate);
  provider.on('unsyncedChanges', onCount);
  window.addEventListener('beforeunload', onBeforeUnload);

  /** The document's text, or the cells of a sheet that were not saved. */
  const text = () => (cells.size === 0 ? textOf(ydoc)
    : [...cells].map((cell) => ydoc.getMap(SHEET_CELLS_KEY).get(cell)).filter((value) => value !== undefined).join('\n'));
  const say = (readable: boolean) => {
    if (said || !theirs()) return;
    said = true;
    sayChangesLost({ title: held.session.title, text: readable ? text() : '' }, key);
  };
  function stopAnswer() {
    if (answer) clearTimeout(answer);
    answer = null;
  }
  const close = (why: Closing) => {
    if (closed) return;
    // The page that still has it closes at once, and what was open for typing in it is lost too.
    if (why === 'no_access') status = why;
    if (why === 'no_access' && listener) {
      stopAnswer();
      return connection.end();
    }
    closed = true;
    open.delete(held);
    stopAnswer();
    // Somebody without access gets nothing of the document, their own words included.
    if (why !== 'signed_out') say(status !== 'no_access');
    ydoc.off('update', onUpdate);
    provider.off('unsyncedChanges', onCount);
    window.removeEventListener('beforeunload', onBeforeUnload);
    connection.destroy();
  };
  /**
   * With no page left, the connection closes as soon as nothing waits; with one, what can't be saved is said. Either
   * way the server's answer comes first. Not inside the provider's own event.
   */
  const settle = () => {
    if (closed || unconfirmed()) return;
    if (unanswered() || paused()) {
      answer ??= setTimeout(() => {
        answer = null;
        if (unconfirmed()) return;
        if (!listener) close('done');
        // Not connected: the next connection brings the answer.
        else if (paused() || (status === 'live' && unanswered())) say(true);
      }, ANSWER_MS);
    } else if (!listener) {
      setTimeout(() => { if (!listener && !unconfirmed()) close('done'); }, 0);
    }
  };

  const held: Held = {
    key,
    close,
    get unsaved() { return unconfirmed(); },
    get waiting() { return !listener && unconfirmed(); },
    adopt(onStatus) {
      listener = onStatus;
      // Not at its next turn, which can be a while off: the person is back at the document.
      if (status !== 'live' && status !== 'connecting') connection.retry();
    },
    session: {
      provider,
      ydoc,
      title: null,
      get status() { return status; },
      get everLive() { return everLive; },
      get readOnlyScope() { return readOnlyScope; },
      get unsaved() { return unconfirmed(); },
      reopen() {
        if (closed || status !== 'read_only') return true;
        if (changed) return false;
        status = 'connecting';
        listener?.(status);
        connection.retry();
        return true;
      },
      release() {
        listener = null;
        if (unanswered()) settle();
        else if (!unconfirmed()) close('done');
      },
    },
  };
  open.add(held);
  return held.session;
}

/** Access to the document is gone: nothing of it stays in this tab. */
export function dropDocumentSession(scope: string | null, documentId: string): void {
  const key = keyOf(scope, documentId);
  takeBackLostChanges(key);
  for (const held of [...open]) if (held.key === key) held.close('no_access');
}
