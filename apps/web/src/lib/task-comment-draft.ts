import type { Editor, JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { chatDraftKey, draftsCleared, readChatDraft, writeChatDraft } from './chat-drafts';
import { resetUndo } from './composer-edits';
import { SentText } from './editor/remove-sent';

/** A comment without an answer for this long counts as not saved: its box can be used again, and Retry sends the same comment. */
export const COMMENT_POST_TIMEOUT_MS = 60_000;

/** Place prefix for a task comment draft in sessionStorage (lib/chat-drafts.ts). */
export const TASK_COMMENT_DRAFT = 'task-comment:';

export type TaskCommentEditor = Pick<Editor, 'state' | 'getText' | 'getJSON' | 'setEditable'> & {
  commands: {
    setContent(content: JSONContent, options?: { emitUpdate?: boolean }): boolean;
    clearContent(emitUpdate?: boolean): boolean;
  };
  view: Pick<Editor['view'], 'updateState'>;
};

export type TaskCommentSendOutcome = { ok: boolean };
type SendWaiter = (outcome: TaskCommentSendOutcome) => void;

type RemainingDraft = { doc: JSONContent; text: string };

type InFlightComment = {
  sent: SentText;
  remaining: RemainingDraft | null;
  waiters: Set<SendWaiter>;
  /** `draftsCleared()` when it was sent. After a sign-out it locks no box and writes no draft. */
  cleared: number;
};

// Comments currently on their way, keyed by draft key (in memory only, never in storage).
const inFlight = new Map<string, InFlightComment>();
const onItsWay = (key: string | null): InFlightComment | undefined => {
  const entry = key ? inFlight.get(key) : undefined;
  return entry?.cleared === draftsCleared() ? entry : undefined;
};

export type TaskCommentSend = {
  readonly key: string | null;
  readonly sent: SentText;
  /** Tracks edits made while the box still shows the task this comment was sent from. */
  see(state: EditorState, ...changes: readonly Transaction[]): void;
  /** Stops tracking edits once the box moves to another task or closes. */
  detach(): void;
  /** Records the answer: updates storage before anyone waiting is told, and clears the in-flight entry. */
  finish(ok: boolean): void;
};

function nodeDraftText(doc: ProseMirrorNode): string {
  return doc.textBetween(0, doc.content.size, '\n', (node) => (node.type.name === 'hardBreak' ? '\n' : '\ufffc'));
}

export function taskCommentDraftKey(who: { orgId: string; userId: string } | null, taskId: string | null | undefined): string | null {
  if (!taskId) return null;
  return chatDraftKey(who, `${TASK_COMMENT_DRAFT}${taskId}`);
}

export function readTaskCommentDraft(key: string | null): JSONContent | null {
  return readChatDraft(key);
}

/** Keeps `doc` when `text` has non-whitespace content; clears the draft when empty. */
export function writeTaskCommentDraft(key: string | null, doc: JSONContent | null, text: string): boolean {
  return writeChatDraft(key, text.trim() ? doc : null);
}

export function dropTaskCommentDraft(key: string | null): void {
  writeChatDraft(key, null);
}

/** Whether a comment for this draft key is currently on its way. */
export function isTaskCommentSending(key: string | null): boolean {
  return Boolean(onItsWay(key));
}

/** Number of in-flight comment sends held in memory. */
export function pendingTaskCommentCount(): number {
  return inFlight.size;
}

/**
 * Starts tracking a comment being sent from `state`. Every edit seen while attached also works out what remains
 * without the sent words using a throw-away transaction, so leaving the task before the answer never loses text typed
 * after pressing send.
 */
export function beginTaskCommentSend(key: string | null, state: EditorState): TaskCommentSend {
  const sent = new SentText(state);
  const entry: InFlightComment = { sent, remaining: null, waiters: new Set(), cleared: draftsCleared() };
  if (key) inFlight.set(key, entry);
  let attached = true;
  let finished = false;
  return {
    key,
    sent,
    see(nextState, ...changes) {
      if (!attached || finished) return;
      sent.see(...changes);
      if (!changes.some((change) => change.docChanged)) return;
      const after = sent.remove(nextState.tr).doc;
      const text = nodeDraftText(after);
      entry.remaining = text.trim() ? { doc: after.toJSON(), text } : null;
    },
    detach() {
      attached = false;
    },
    finish(ok) {
      if (finished) return;
      finished = true;
      attached = false;
      if (key && inFlight.get(key) === entry) inFlight.delete(key);
      if (ok && entry.cleared === draftsCleared()) {
        if (entry.remaining) writeTaskCommentDraft(key, entry.remaining.doc, entry.remaining.text);
        else dropTaskCommentDraft(key);
      }
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) waiter({ ok });
    },
  };
}

/** Calls `listener` once the in-flight comment for `key` finishes, after storage has been updated. */
export function onTaskCommentSent(key: string | null, listener: SendWaiter): () => void {
  const entry = onItsWay(key);
  if (!entry) return () => {};
  entry.waiters.add(listener);
  return () => { entry.waiters.delete(listener); };
}

/**
 * Fills the comment box from the kept draft for `key` and starts undo afresh so nothing from another task or a sent
 * comment can be undone back into it. When `clearIfEmpty` is true and no draft is kept, clears the box.
 */
export function fillTaskCommentBox(
  editor: TaskCommentEditor,
  key: string | null,
  { clearIfEmpty }: { clearIfEmpty: boolean },
): string {
  const kept = readTaskCommentDraft(key);
  if (kept) {
    editor.commands.setContent(kept, { emitUpdate: false });
    resetUndo(editor);
    return editor.getText();
  }
  if (clearIfEmpty) {
    editor.commands.clearContent(false);
    resetUndo(editor);
    return '';
  }
  const text = editor.getText();
  if (key && text.trim()) writeTaskCommentDraft(key, editor.getJSON(), text);
  return text;
}

/**
 * When a comment for `key` is already on its way (returning to the task or reopening the panel), locks the box until
 * the answer arrives, then refills it from storage, unlocks it, and tells the caller if the box still shows `key`.
 */
export function waitForTaskCommentSend(
  key: string | null,
  {
    currentKey,
    editor,
    onBusy,
    onSettled,
  }: {
    currentKey: () => string | null;
    editor: () => TaskCommentEditor | null;
    onBusy: (busy: boolean) => void;
    onSettled: (text: string, outcome: TaskCommentSendOutcome) => void;
  },
): () => void {
  if (!key || !isTaskCommentSending(key)) return () => {};
  onBusy(true);
  editor()?.setEditable(false, false);
  return onTaskCommentSent(key, (outcome) => {
    if (currentKey() !== key) return;
    const box = editor();
    const text = box ? fillTaskCommentBox(box, key, { clearIfEmpty: true }) : '';
    box?.setEditable(true, false);
    onBusy(false);
    onSettled(text, outcome);
  });
}
