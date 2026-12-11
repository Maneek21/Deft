'use client';

// The quiet note under the chat composer and the document editor (M2): when
// the @ list inserts a person who won't be told (not in the chat, can't open
// the document), say so. Only people tagged with the list in this session are
// checked. A note goes as soon as its mention leaves the content (sent,
// deleted), and the remaining notes are asked again when the box gets focus
// back (someone may have been added to the chat or given access meanwhile).
// The content is read only while a note shows.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import {
  MENTION_REACH_MAX, fetchMentionReach, mentionReachNote, taggedPersonId, type MentionReachContext, type MentionReachItem,
} from '@/lib/mention-reach';

const contextKey = (context: MentionReachContext | null) =>
  context ? `${context.kind}:${context.id}:${context.kind === 'space' ? context.label ?? '' : ''}` : '';

type Found = { key: string; items: MentionReachItem[] };

/** Which of `ids` the editor's content still tags. */
function stillTagged(editor: Editor, ids: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  editor.state.doc.descendants((node) => {
    // Once every id is found, every later node is skipped without a look inside.
    if (found.size === ids.size) return false;
    const id = taggedPersonId(node.type.name, node.attrs);
    if (id && ids.has(id)) found.add(id);
    return true;
  });
  return found;
}

export function useMentionReach(editor: Editor | null, context: MentionReachContext | null) {
  const key = contextKey(context);
  const contextRef = useRef(context);
  contextRef.current = context;
  const keyRef = useRef(key);
  keyRef.current = key;
  // Kept with the chat or document they were asked in: a new one starts with no notes.
  const [found, setFound] = useState<Found>({ key: '', items: [] });
  const foundRef = useRef(found);
  foundRef.current = found;
  const unreached = found.key === key ? found.items : [];

  const tagged = useCallback((personId: string) => {
    const asked = contextRef.current;
    const askedKey = keyRef.current;
    if (!asked || personId === 'here' || personId === 'all') return;
    void fetchMentionReach(asked, [personId]).then((answer) => {
      if (keyRef.current !== askedKey) return;
      const item = answer.find((entry) => entry.id === personId);
      if (!item || item.will_notify) return;
      setFound((previous) => {
        const items = previous.key === askedKey ? previous.items : [];
        return items.some((entry) => entry.id === item.id) ? previous : { key: askedKey, items: [...items, item] };
      });
    });
  }, []);

  // While a note shows: drop it once its mention is gone, and ask again when the box gets focus back.
  // It also runs whenever a note is added, so an answer that arrives after its mention was deleted shows nothing.
  const watching = unreached.length > 0;
  useEffect(() => {
    if (!editor || !watching) return;
    const prune = () => {
      if (editor.isDestroyed) return;
      const current = foundRef.current;
      if (current.key !== keyRef.current || current.items.length === 0) return;
      const present = stillTagged(editor, new Set(current.items.map((item) => item.id)));
      if (present.size === current.items.length) return;
      setFound((previous) => previous.key !== current.key ? previous
        : { key: previous.key, items: previous.items.filter((item) => present.has(item.id)) });
    };
    const recheck = () => {
      const asked = contextRef.current;
      const current = foundRef.current;
      if (!asked || current.key !== keyRef.current || current.items.length === 0) return;
      // At most MENTION_REACH_MAX people per question.
      const ids = current.items.map((item) => item.id);
      const batches: string[][] = [];
      for (let at = 0; at < ids.length; at += MENTION_REACH_MAX) batches.push(ids.slice(at, at + MENTION_REACH_MAX));
      void Promise.all(batches.map((batch) => fetchMentionReach(asked, batch))).then((answers) => {
        // Only a yes is acted on: anyone not answered yes keeps their note.
        const nowTold = new Set(answers.flat().filter((entry) => entry.will_notify).map((entry) => entry.id));
        if (nowTold.size === 0 || keyRef.current !== current.key) return;
        setFound((previous) => previous.key !== current.key ? previous
          : { key: previous.key, items: previous.items.filter((item) => !nowTold.has(item.id)) });
      });
    };
    prune();
    editor.on('update', prune);
    editor.on('focus', recheck);
    return () => { editor.off('update', prune); editor.off('focus', recheck); };
  }, [editor, watching, unreached.length]);

  const notes = context ? unreached.map((item) => ({ id: item.id, text: mentionReachNote(context, item.name) })) : [];
  return { tagged, notes };
}

export function MentionReachNotes({ notes, className }: { notes: Array<{ id: string; text: string }>; className?: string }) {
  if (notes.length === 0) return null;
  return (
    <div className={className} role="status" aria-live="polite" data-testid="mention-reach-notes">
      {notes.map((note) => (
        <p key={note.id} className="text-[11px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>{note.text}</p>
      ))}
    </div>
  );
}
