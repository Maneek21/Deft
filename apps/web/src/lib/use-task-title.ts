import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { isSignedInStill } from './session-writer';
import { onUnsavedAsked } from './unsaved-changes';
import { onItsWay, type ExpectedValues } from './task-saves';

const SAVE_AFTER_MS = 500;

/** Why a title was not saved. `unsure`: no answer came, so it may be saved. `newer`: the title that somebody else gave it. */
export type TitleRefusal = { reason: string; unsure: boolean; code?: string; newer?: string; /** What the server may hold now, for another try. */ expected?: ExpectedValues };

type Options = {
  taskId: string;
  /** The title the server holds, as last read. */
  saved: string;
  /**
   * Saves one title of one task in place of `from`, or of just the `replaces` that the person agreed to, for the `session`
   * it was typed in. Answers why not, or null once it is saved. `leaving`: the page goes away.
   */
  save: (taskId: string, title: string, from: string, how: { session: string | null; replaces?: ExpectedValues; leaving?: boolean }) => Promise<TitleRefusal | null>;
  /** A title that was not saved, of a task that is not open any more. */
  onLeftUnsaved: (taskId: string, title: string, refusal: TitleRefusal) => void;
};

/** One task's title as it is being written. It outlives the open task until its last save is answered. */
type Writing = {
  taskId: string;
  /** What is typed and not sent yet. */
  waiting: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  sending: boolean;
  /** The title before this edit, and whether the server may hold another one since. */
  before: string | null;
  changed: boolean;
  /** What the server holds, as far as this page knows. */
  saved: string;
  /** The title that the words in the box take the place of: the one on the screen when the box opened, or saved from it since. */
  from: string;
  /** After "Use mine", until a title is saved: the one that the message named, and those sent since that may be saved. */
  replaces?: string[];
  /** The last title that was not saved, until it is, or is given up. */
  failed: (TitleRefusal & { title: string }) | null;
  /** The box was emptied since: a title that was not saved is given up. */
  emptied: boolean;
  /** Who typed it: the access token of then. Nothing of it is sent or said for anybody else. */
  session: string | null;
};

const how = ({ session, replaces }: Writing, leaving = false) => ({ session, leaving, ...(replaces && { replaces: { title: [...replaces] } }) });

/**
 * The title of the open task while it is written: saved half a second after the last letter, at once on Enter, on
 * leaving the box, the task or the page, and one save after the other. A title that is not saved stays in the box.
 */
export function useTaskTitle(options: Options) {
  const { taskId, saved } = options;
  const latest = useRef(options);
  latest.current = options;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<TitleRefusal | null>(null);
  const problem = refusal?.reason ?? null;
  const writing = useRef<Writing>(null!);
  if (!writing.current || writing.current.taskId !== taskId) {
    writing.current = { taskId, waiting: null, timer: undefined, sending: false, before: null, changed: false, saved, from: saved, failed: null, emptied: false, session: api.getAccessToken() };
  }
  const now = writing.current;
  if (!now.sending) now.saved = saved;

  const send = async (one: Writing) => {
    clearTimeout(one.timer);
    if (one.sending || one.waiting === null) return;
    const open = () => writing.current === one && mounted.current;
    one.sending = true;
    if (open()) { setSaving(true); setRefusal(null); }
    while (one.waiting !== null) {
      const title = one.waiting;
      one.waiting = null;
      one.failed = null;
      if (!isSignedInStill(one.session) || (title === one.saved && !one.changed && !onItsWay(one.taskId, 'title'))) continue;
      const refusal = await latest.current.save(one.taskId, title, one.from, how(one));
      if (refusal === null) {
        one.saved = one.from = title;
        one.replaces = undefined;
      } else {
        one.failed = { title, ...refusal };
        if (refusal.unsure) one.replaces?.push(title);
      }
      if (refusal === null || refusal.unsure) one.changed = title !== one.before;
    }
    one.sending = false;
    if (one.emptied || !isSignedInStill(one.session)) one.failed = null;
    if (!open()) return sayLeft(one);
    setSaving(false);
    setRefusal(one.failed);
  };
  const sayLeft = (one: Writing) => {
    if (one.failed && isSignedInStill(one.session)) latest.current.onLeftUnsaved(one.taskId, one.failed.title, one.failed);
  };

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    setEditing(false);
    setSaving(false);
    setRefusal(null);
    const one = writing.current;
    // A reload ends the page's timers: what waits goes out now, also beside a save that is on its way.
    const leave = () => {
      if (one.waiting === null) return;
      clearTimeout(one.timer);
      const title = one.waiting;
      one.waiting = null;
      if (isSignedInStill(one.session) && (title !== one.saved || one.sending || onItsWay(one.taskId, 'title'))) void latest.current.save(one.taskId, title, one.from, how(one, true));
    };
    const stopSaying = onUnsavedAsked(() => (one.waiting !== null || one.failed ? [{ kind: 'task', id: one.taskId }] : []));
    window.addEventListener('pagehide', leave);
    return () => {
      mounted.current = false;
      stopSaying();
      window.removeEventListener('pagehide', leave);
      if (one.waiting !== null) void send(one);
      else if (!one.sending) sayLeft(one);
    };
  }, [taskId]);

  useEffect(() => {
    if (problem === null) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [problem]);

  return {
    editing,
    /** The box stays until its words are saved. */
    boxOpen: editing || saving || problem !== null,
    value,
    problem,
    /** The title that somebody else gave it meanwhile, when that is the problem. */
    newer: refusal?.newer,
    begin() {
      if (problem === null && !now.sending) {
        now.before = now.from = now.saved;
        now.replaces = undefined;
        now.changed = false;
        now.emptied = false;
        setValue(now.saved);
      }
      setEditing(true);
    },
    type(next: string) {
      setEditing(true);
      setValue(next);
      now.session = api.getAccessToken();
      clearTimeout(now.timer);
      // An empty title is never saved.
      now.waiting = next.trim() || null;
      now.emptied = now.waiting === null;
      if (now.waiting !== null) now.timer = setTimeout(() => void send(now), SAVE_AFTER_MS);
      else {
        now.failed = null;
        setRefusal(null);
      }
    },
    finish() {
      setEditing(false);
      void send(now);
    },
    /** Back to the title before this edit, also when part of the new one is saved already. */
    cancel() {
      clearTimeout(now.timer);
      // Asked for already, and not saved: the box closes all the same.
      // Nor is the title that somebody else gave it taken back.
      const gaveUp = refusal?.newer !== undefined || (problem !== null && value.trim() === now.before);
      now.waiting = !gaveUp && (now.changed || now.sending) ? now.before : null;
      now.failed = null;
      now.emptied = false;
      setValue(now.before ?? now.saved);
      setRefusal(null);
      setEditing(false);
      void send(now);
    },
    /** Sends the words in the box again, in place of the newer title when that was the problem. */
    retry() {
      if (refusal?.newer !== undefined) {
        now.from = refusal.newer;
        now.replaces = [refusal.newer];
      }
      now.waiting = value.trim() || null;
      void send(now);
    },
  };
}
