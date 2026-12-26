import { useEffect, useRef, useState } from 'react';

const SAVE_AFTER_MS = 500;

type Options = {
  taskId: string;
  /** The title the server holds, as last read. */
  saved: string;
  /** Saves one title of one task. Answers why not, or null once it is saved. `unsure`: no answer came, so it may be saved. `leaving`: the page goes away. */
  save: (taskId: string, title: string, leaving?: boolean) => Promise<{ reason: string; unsure: boolean } | null>;
  /** A title that was not saved, of a task that is not open any more. */
  onLeftUnsaved: (taskId: string, title: string, reason: string) => void;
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
  /** The last title that was not saved, until it is, or is given up. */
  failed: { title: string; reason: string } | null;
  /** The box was emptied since: a title that was not saved is given up. */
  emptied: boolean;
};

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
  const [problem, setProblem] = useState<string | null>(null);
  const writing = useRef<Writing>(null!);
  if (!writing.current || writing.current.taskId !== taskId) {
    writing.current = { taskId, waiting: null, timer: undefined, sending: false, before: null, changed: false, saved, failed: null, emptied: false };
  }
  const now = writing.current;
  if (!now.sending) now.saved = saved;

  const send = async (one: Writing) => {
    clearTimeout(one.timer);
    if (one.sending || one.waiting === null) return;
    const open = () => writing.current === one && mounted.current;
    one.sending = true;
    if (open()) { setSaving(true); setProblem(null); }
    while (one.waiting !== null) {
      const title = one.waiting;
      one.waiting = null;
      one.failed = null;
      if (title === one.saved && !one.changed) continue;
      const refusal = await latest.current.save(one.taskId, title);
      if (refusal === null) one.saved = title;
      else one.failed = { title, reason: refusal.reason };
      if (refusal === null || refusal.unsure) one.changed = title !== one.before;
    }
    one.sending = false;
    if (one.emptied) one.failed = null;
    if (!open()) return sayLeft(one);
    setSaving(false);
    setProblem(one.failed?.reason ?? null);
  };
  const sayLeft = (one: Writing) => {
    if (one.failed) latest.current.onLeftUnsaved(one.taskId, one.failed.title, one.failed.reason);
  };

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    setEditing(false);
    setSaving(false);
    setProblem(null);
    const one = writing.current;
    // A reload ends the page's timers: what waits goes out now, also beside a save that is on its way.
    const leave = () => {
      if (one.waiting === null) return;
      clearTimeout(one.timer);
      const title = one.waiting;
      one.waiting = null;
      if (title !== one.saved || one.sending) void latest.current.save(one.taskId, title, true);
    };
    window.addEventListener('pagehide', leave);
    return () => {
      mounted.current = false;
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
    begin() {
      if (problem === null && !now.sending) {
        now.before = now.saved;
        now.changed = false;
        now.emptied = false;
        setValue(now.saved);
      }
      setEditing(true);
    },
    type(next: string) {
      setEditing(true);
      setValue(next);
      clearTimeout(now.timer);
      // An empty title is never saved.
      now.waiting = next.trim() || null;
      now.emptied = now.waiting === null;
      if (now.waiting !== null) now.timer = setTimeout(() => void send(now), SAVE_AFTER_MS);
      else {
        now.failed = null;
        setProblem(null);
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
      const gaveUp = problem !== null && value.trim() === now.before;
      now.waiting = !gaveUp && (now.changed || now.sending) ? now.before : null;
      now.failed = null;
      now.emptied = false;
      setValue(now.before ?? now.saved);
      setProblem(null);
      setEditing(false);
      void send(now);
    },
    retry() {
      now.waiting = value.trim() || null;
      void send(now);
    },
  };
}
