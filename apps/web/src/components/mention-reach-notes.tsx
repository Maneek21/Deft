'use client';

// The quiet note under the chat composer and the document editor (M2): when
// the @ list inserts a person who won't be told (not in the chat, can't open
// the document), say so. Only people tagged with the list in this session are
// checked, and a note goes as soon as their mention leaves the content (sent,
// deleted), so a document's older mentions never fill the space.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { fetchMentionReach, mentionReachNote, taggedPeopleIn, type MentionReachContext, type MentionReachItem } from '@/lib/mention-reach';

const contextKey = (context: MentionReachContext | null) =>
  context ? `${context.kind}:${context.id}:${context.kind === 'space' ? context.label ?? '' : ''}` : '';

export function useMentionReach(editor: Editor | null, context: MentionReachContext | null) {
  const key = contextKey(context);
  const contextRef = useRef(context);
  contextRef.current = context;
  const keyRef = useRef(key);
  keyRef.current = key;
  // Kept with the chat or document they were asked in: a new one starts with no notes.
  const [found, setFound] = useState<{ key: string; items: MentionReachItem[] }>({ key: '', items: [] });
  const unreached = found.key === key ? found.items : [];
  const [present, setPresent] = useState<ReadonlySet<string>>(new Set());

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

  // Which of them are still in the content: read only while there is a note to keep or drop.
  const watching = unreached.length > 0;
  useEffect(() => {
    if (!editor || !watching) return;
    const read = () => { if (!editor.isDestroyed) setPresent(taggedPeopleIn(editor.getJSON())); };
    read();
    editor.on('update', read);
    return () => { editor.off('update', read); };
  }, [editor, watching]);

  const notes = context
    ? unreached.filter((item) => present.has(item.id)).map((item) => ({ id: item.id, text: mentionReachNote(context, item.name) }))
    : [];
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
