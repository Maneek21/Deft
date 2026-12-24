/**
 * Surface-agnostic action handlers shared by the command palette and the chat
 * slash menu's chat-only commands. Lives outside any one component so both
 * the palette (`>dnd`, `Set status`, …) and chat composer (`/dnd`, `/status`, …)
 * dispatch to one implementation — preventing future field-name drift like
 * the `status_emoji` vs `emoji` bug we just fixed.
 *
 * Functions take their own dependencies (router, api, etc.) so they can run
 * outside React. They never touch React state directly.
 */
import type { api as ApiClient } from './api';
import type { useRouter } from 'next/navigation';
import { driveWrite } from './drive-actions';

type Api = typeof ApiClient;
type Router = ReturnType<typeof useRouter>;

/**
 * Module-level pubsub for cross-surface dialog opens. We initially used custom
 * DOM events on `document`, but React Strict Mode + Next dev's component
 * lifecycle would intermittently detach the listener (cleanup ran without a
 * matching re-mount), leaving the event unhandled. Module-level callbacks set
 * by `useEffect` are immune — even if cleanup nulls them, the next mount
 * re-assigns them, and the dispatch site does a noop when null.
 */
let openTaskQuickCreateFn: (() => void) | null = null;
let openCreateSpaceFn: (() => void) | null = null;

/**
 * Called by /tasks page's useEffect — registers the callback target.
 *
 * Note: returns a no-op cleanup. With React Strict Mode + Next dev hot
 * reload, the effect cleanup can run without a matching re-mount (we saw
 * this in audits — one UNMOUNT log with no follow-up MOUNT). Nulling on
 * cleanup would then leave the dispatcher pointing at nothing. Each new
 * register simply overwrites; the staleness window is one render.
 */
export function registerOpenTaskQuickCreate(fn: () => void): () => void {
  openTaskQuickCreateFn = fn;
  return () => {};
}

/** Same pattern as `registerOpenTaskQuickCreate` — see its note. */
export function registerOpenCreateSpace(fn: () => void): () => void {
  openCreateSpaceFn = fn;
  return () => {};
}

/**
 * Open the task quick-create dialog. If already on /tasks, fire the
 * registered callback directly. Otherwise, navigate to /tasks?new=1 and let
 * the page open the dialog from its URL handler (no race with mount).
 */
export function openTaskQuickCreate(router: Router, currentPath: string) {
  if (currentPath.startsWith('/tasks')) {
    openTaskQuickCreateFn?.();
  } else {
    router.push('/tasks?new=1');
  }
}

/** Open the new-space modal (sidebar registers on mount). */
export function openCreateSpace() {
  openCreateSpaceFn?.();
}

/**
 * Create a document in the caller's My drive and open it at /d/<id>. The one
 * path the `g n` shortcut, the palette and quick actions share (the chat and
 * thread `note` commands post the document's card instead: createNoteInChat).
 * A failure comes back as a message every caller shows. One creation runs at
 * a time: a second call while one is in flight gets the same promise, so a
 * repeated Enter or `g n` makes one document.
 */
export type CreateDocumentOutcome = { ok: true; id: string } | { ok: false; message: string };

let creatingDocument: Promise<CreateDocumentOutcome> | null = null;

function createFailure(outcome: { status: number | null; message: string }): CreateDocumentOutcome {
  if (outcome.status === 503) return { ok: false, message: 'The workspace is paused right now. Try again when it resumes.' };
  if (outcome.status === 403) return { ok: false, message: "You can't create documents in your drive." };
  return { ok: false, message: outcome.message };
}

/** Makes a document in the caller's My drive and goes nowhere: what createDocumentAndOpen and createNoteInChat share. */
async function createInMyDrive(api: Pick<Api, 'post'>, title?: string): Promise<CreateDocumentOutcome> {
  const mine = await driveWrite<{ drive?: { id?: string } }>(() => api.post('/api/drives/mine'), 'Could not open your drive');
  if (!mine.ok) return createFailure(mine);
  const driveId = mine.body.drive?.id;
  if (!driveId) return { ok: false, message: 'Could not open your drive' };
  const trimmed = title?.trim();
  const created = await driveWrite<{ document?: { id?: string } }>(
    () => api.post('/api/documents', { drive_id: driveId, ...(trimmed ? { title: trimmed } : {}) }),
    'Could not create the document',
  );
  if (!created.ok) return createFailure(created);
  const id = created.body.document?.id;
  if (!id) return { ok: false, message: 'Could not create the document' };
  return { ok: true, id };
}

async function createDocument(api: Pick<Api, 'post'>, router: Pick<Router, 'push'>, title?: string): Promise<CreateDocumentOutcome> {
  const outcome = await createInMyDrive(api, title);
  if (outcome.ok) router.push(`/d/${outcome.id}`);
  return outcome;
}

export function createDocumentAndOpen(
  api: Pick<Api, 'post'>,
  router: Pick<Router, 'push'>,
  title?: string,
): Promise<CreateDocumentOutcome> {
  if (creatingDocument) return creatingDocument;
  const run = createDocument(api, router, title).finally(() => { if (creatingDocument === run) creatingDocument = null; });
  creatingDocument = run;
  return run;
}

/**
 * The text of the message `/note` posts with the document's card. Never the
 * title: a member who can't open the document sees only its locked card (the
 * 13 Nov audience rule), and each reader's card is read for them.
 */
export const NOTE_CARD_TEXT = 'Started a document';
/**
 * The notice the card's post records (the API's lib/message-notice.ts): it says what someone did and asks no
 * agent anything, so neither Defty nor a BYOA employee wakes for it.
 */
export const NOTE_CARD_NOTICE = 'note_card';
/** What `/note` says when the document was made but its card couldn't be posted. */
export const NOTE_NOT_POSTED = "The document is in My drive, but it couldn't be posted here.";

/** A message as POST /api/messages/:spaceId answers it; each caller reads it as its own message list's type. */
export type PostedMessage = { id: string } & Record<string, unknown>;

export type NoteInChatOutcome<M extends { id: string } = PostedMessage> =
  | { ok: true; documentId: string; messageId: string; message: M }
  | { ok: false; message: string; documentId?: string };

/** The `/note` in flight for each place (a chat, or one thread in it). */
const notesInFlight = new Map<string, Promise<NoteInChatOutcome>>();

async function postNoteInChat(api: Pick<Api, 'post'>, target: { spaceId: string; parentId?: string }, title?: string): Promise<NoteInChatOutcome> {
  const created = await createInMyDrive(api, title);
  if (!created.ok) return { ok: false, message: created.message };
  const documentId = created.id;
  const body = {
    content: NOTE_CARD_TEXT,
    document_ids: [documentId],
    notice: NOTE_CARD_NOTICE,
    ...(target.parentId ? { parent_id: target.parentId } : {}),
  };
  // One document, one card: a retry of this post replays it rather than posting the card twice.
  const posted = await driveWrite<Record<string, unknown>>(
    () => api.post(`/api/messages/${encodeURIComponent(target.spaceId)}`, body, { headers: { 'Idempotency-Key': `note-card:${documentId}` } }),
    NOTE_NOT_POSTED,
  );
  const message = posted.ok ? posted.body : null;
  if (!message || typeof message.id !== 'string' || !message.id) return { ok: false, message: NOTE_NOT_POSTED, documentId };
  // The posted message itself, so the caller shows its card at once, whether or not the socket delivers it.
  return { ok: true, documentId, messageId: message.id, message: message as PostedMessage };
}

/**
 * `/note` in a chat or a thread (CONN-A4): makes the document in My drive,
 * then posts its card where `/note` was typed, as a reply when `parentId` is
 * given, and answers with the posted message. It navigates nowhere; the card
 * opens the document. If the post fails, the document stays in My drive and
 * the outcome says so. One `/note` runs at a time in each place: a second
 * call there while one is in flight gets the same promise, so a repeated
 * Enter makes one document and one card. `M` is the caller's message type.
 */
export function createNoteInChat<M extends { id: string } = PostedMessage>(
  deps: { api: Pick<Api, 'post'> },
  target: { spaceId: string; parentId?: string },
  title?: string,
): Promise<NoteInChatOutcome<M>> {
  const key = JSON.stringify([target.spaceId, target.parentId ?? null]);
  const inFlight = notesInFlight.get(key);
  if (inFlight) return inFlight as unknown as Promise<NoteInChatOutcome<M>>;
  const run = postNoteInChat(deps.api, target, title).finally(() => { if (notesInFlight.get(key) === run) notesInFlight.delete(key); });
  notesInFlight.set(key, run);
  return run as unknown as Promise<NoteInChatOutcome<M>>;
}

/** The only slash command a thread composer acts on; every other one behaves as it did before (posted as text, or ignored). */
export const THREAD_SLASH_COMMANDS = ['note'] as const;

/**
 * A thread composer's `/note` makes a document and posts its card as a reply
 * in the thread (createNoteInChat); `onPosted` gets the reply, its id and the
 * document, so the thread shows the card and the posting prompt under it. A
 * failure throws its message. Any other command is left alone: no request, no
 * rejection.
 */
export async function runThreadSlashCommand<M extends { id: string } = PostedMessage>(
  command: string,
  args: string,
  deps: {
    api: Pick<Api, 'post'>;
    spaceId: string;
    parentId: string;
    onPosted: (posted: { messageId: string; documentId: string; message: M }) => void;
  },
): Promise<void> {
  if (command !== 'note') return;
  const outcome = await createNoteInChat<M>({ api: deps.api }, { spaceId: deps.spaceId, parentId: deps.parentId }, args || undefined);
  if (!outcome.ok) throw new Error(outcome.message);
  deps.onPosted({ messageId: outcome.messageId, documentId: outcome.documentId, message: outcome.message });
}

/**
 * Toggle Do Not Disturb based on the user's current status. Mirrors the
 * branching in the chat /dnd command (`status_text === 'Do Not Disturb'`).
 * Caller passes the current status_text so this stays stateless. Throws when
 * the server refuses.
 */
export async function toggleDnd(api: Api, currentStatusText: string | null): Promise<{ dndOn: boolean }> {
  const isDndNow = currentStatusText === 'Do Not Disturb';
  if (isDndNow) {
    if (!(await api.delete('/api/users/status')).ok) throw new Error('Do Not Disturb could not be turned off');
    return { dndOn: false };
  }
  if (!(await api.patch('/api/users/dnd', { enabled: true })).ok) throw new Error('Do Not Disturb could not be turned on');
  return { dndOn: true };
}

/**
 * Parse a "<emoji> <text>" string and PATCH the user's status. Mirrors the
 * chat /status command exactly so behavior matches both entry points.
 */
export async function setStatusFromArgs(api: Api, args: string): Promise<{ emoji: string; text: string }> {
  const trimmed = args.trim();
  const emojiMatch = trimmed.match(/^(\p{Emoji_Presentation}|\p{Emoji}️?)\s*(.*)/u);
  const emoji = emojiMatch?.[1] || '💬';
  const text = emojiMatch?.[2]?.trim() || trimmed || 'Busy';
  if (!(await api.patch('/api/users/status', { emoji, text, expires_at: null })).ok) throw new Error('The status could not be saved');
  return { emoji, text };
}

/**
 * Parse a "<duration> <text>" string and POST a reminder. Uses the same
 * parseReminderTime helper as the chat /remind command.
 */
export async function createReminderFromArgs(
  api: Api,
  parseDuration: (input: string) => { ms: number; label: string } | null,
  args: string,
): Promise<{ ms: number; label: string; text: string }> {
  const trimmed = args.trim();
  const parts = trimmed.split(/\s+/);
  const timeStr = parts[0] || '20m';
  const text = parts.slice(1).join(' ') || 'Reminder';
  const parsed = parseDuration(timeStr);
  const ms = parsed?.ms || 20 * 60_000;
  const label = parsed?.label || 'in 20m';
  const remindAt = new Date(Date.now() + ms).toISOString();
  const response = await api.post('/api/reminders', { content: text, remind_at: remindAt });
  if (!response.ok) {
    // A refusal (the workspace's reminder limit) says why, in the server's words.
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(body && typeof body.error === 'string' && body.error.trim() ? body.error : 'Failed to set reminder');
  }
  return { ms, label, text };
}

/**
 * Find Defty (the platform agent) and open a DM. Defty has a fixed system
 * email — same lookup the sidebar uses to pin Defty at the top of DMs.
 */
const DEFTY_EMAIL = 'deft-agent@system.local';

type MemberSummary = { id: string; name?: string; email?: string; kind?: string };

async function fetchMembers(api: Pick<Api, 'get'>): Promise<MemberSummary[] | null> {
  const res = await api.get('/api/members');
  if (!res.ok) return null;
  const data = await res.json() as unknown;
  const list = Array.isArray(data) ? data : (data as { members?: unknown } | null)?.members;
  return Array.isArray(list) ? list as MemberSummary[] : null;
}

/**
 * Open (or reuse) a DM with one member and select it. Returns true only when
 * the DM space exists, is in the reloaded space list, and was selected. It never throws, and it does not need
 * the member to be in a cached list: the name comes from the caller, the
 * cache, or a fresh member read, in that order.
 */
export async function openDirectMessage({
  api,
  currentUserName,
  memberId,
  memberName,
  cachedMembers,
  reloadSpaces,
  selectSpace,
}: {
  api: Pick<Api, 'get' | 'post'>;
  currentUserName: string;
  memberId: string;
  memberName?: string;
  cachedMembers: ReadonlyArray<{ id: string; name: string }>;
  /** Reloads the space list; resolves to the loaded spaces, or null when the reload failed. */
  reloadSpaces: () => Promise<ReadonlyArray<{ id: string }> | null>;
  selectSpace: (spaceId: string) => void;
}): Promise<boolean> {
  try {
    let name = memberName?.trim() || cachedMembers.find((m) => m.id === memberId)?.name;
    if (!name) {
      const members = await fetchMembers(api);
      name = members?.find((m) => m.id === memberId)?.name;
    }
    if (!name) return false;
    // POST /api/spaces with type dm: the API returns the existing DM if one exists.
    const res = await api.post('/api/spaces', {
      name: `${currentUserName}, ${name}`,
      type: 'dm',
      user_ids: [memberId],
    });
    if (!res.ok) return false;
    const space = await res.json() as { id?: unknown } | null;
    if (!space || typeof space.id !== 'string' || !space.id) return false;
    // The chat page renders only a space that is in the loaded list, so
    // report success only once the reload succeeded and includes this DM.
    const spaces = await reloadSpaces();
    if (!spaces?.some((loaded) => loaded.id === space.id)) return false;
    selectSpace(space.id);
    return true;
  } catch {
    return false;
  }
}

/** How opening Defty's DM went: opened, Defty not among the people this person can see, or failed. */
export type DeftyDmOutcome = 'opened' | 'not_listed' | 'failed';

/**
 * Find Defty and open its DM.
 * Defty is found by the workspace's Defty user id (the session's
 * `org.defty_user_id`) when the caller has it: a guest's member list carries
 * no one else's email, so the email alone never finds Defty for a guest (Q15).
 */
export async function openDeftyDmOutcome(
  api: Api,
  openDmWith: (memberId: string, memberName?: string) => Promise<boolean>,
  deftyUserId?: string | null,
): Promise<DeftyDmOutcome> {
  try {
    const members = await fetchMembers(api);
    if (!members) return 'failed';
    const defty = (deftyUserId ? members.find(m => m.id === deftyUserId) : undefined)
      ?? members.find(m => m.email === DEFTY_EMAIL);
    if (!defty) return 'not_listed';
    return (await openDmWith(defty.id, defty.name)) === true ? 'opened' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Find Defty and open its DM. Returns true only when the DM actually opened. */
export async function openDeftyDm(
  api: Api,
  openDmWith: (memberId: string, memberName?: string) => Promise<boolean>,
  deftyUserId?: string | null,
): Promise<boolean> {
  return (await openDeftyDmOutcome(api, openDmWith, deftyUserId)) === 'opened';
}

export const DEFTY_OPEN_FAILED = 'Could not open a chat with Defty. Try again.';
/**
 * A guest sees, and may start a DM with, only the people they share a space
 * with (people-visibility-sql.ts, POST /api/spaces), so a guest who shares none
 * with Defty is not helped by trying again: say what does help.
 */
export const DEFTY_GUEST_NOTE = 'Guests can chat with Defty once a member adds them to a space with Defty.';

/** What to tell the person when Defty's DM did not open; null when it did. */
export function deftyOpenProblem(outcome: DeftyDmOutcome, isGuest: boolean): string | null {
  if (outcome === 'opened') return null;
  return outcome === 'not_listed' && isGuest ? DEFTY_GUEST_NOTE : DEFTY_OPEN_FAILED;
}
