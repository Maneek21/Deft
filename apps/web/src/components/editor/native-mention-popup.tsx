'use client';
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { useChatContext } from '@/lib/chat-context';
import { findUnboundAiHandle } from '@/lib/mention-suggestions';
import type { NativeProjection } from '@/lib/native-mentions';
import { AgentMentionHelp } from '../agent-mention-help';

export type NativeMentionPopupRef = { onKeyDown: (event: KeyboardEvent) => boolean };
export type NativeMentionPopupProps = {
  items: NativeProjection[]; command: (item: NativeProjection) => void; loading?: boolean; error?: string;
  /** What was typed after the @. `query`: the same in chat, whose list explains a name that is no agent's. */
  words?: string; query?: string; onTakesKeys?: (takesKeys: boolean) => void;
  /** There is nothing to pick, and the keys are the editor's. */
  letsKeysGo?: boolean;
};
const note = (item: NativeProjection) => item.ask_for_access ?? (item.not_in_room ? 'Not in this room' : item.description);

export const NativeMentionPopup = forwardRef<NativeMentionPopupRef, NativeMentionPopupProps>(
  function NativeMentionPopup({ items, command, loading, error, words, query, onTakesKeys, letsKeysGo = false }, ref) {
    const { orgMembers, orgMembersLoaded = orgMembers.length > 0 } = useChatContext();
    const handle = query && orgMembersLoaded && !loading && !error ? findUnboundAiHandle(query, orgMembers, items) : null;
    // What can be picked: an agent this person may not use is shown and passed over.
    const open = items.flatMap((item, i) => (item.ask_for_access ? [] : [i]));
    // Nothing to pick, and none on its way: the keys stay with the editor.
    const nothing = letsKeysGo || (!loading && !open.length);
    // The chat composer sees Enter before the suggestion plugin does.
    useLayoutEffect(() => { onTakesKeys?.(!nothing); }, [nothing, onTakesKeys]);
    const [index, setIndex] = useState(0);
    // Other words or other rows start at the first row. The same ones, only read again, keep the choice.
    const listed = JSON.stringify([words, items.map((item) => [item.ref.resource_type, item.ref.resource_id])]);
    const [indexIn, setIndexIn] = useState(listed);
    if (!loading && indexIn !== listed) { setIndexIn(listed); setIndex(0); }
    const place = Math.min(index, Math.max(0, open.length - 1));
    const selected = open[place] ?? -1;
    const list = useRef<HTMLDivElement>(null);
    // The arrow keys can reach a line the list has scrolled away.
    useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [selected]);
    useImperativeHandle(ref, () => ({ onKeyDown(event) {
      if (event.isComposing || event.keyCode === 229 || nothing) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setIndex((place + (event.key === 'ArrowDown' ? 1 : -1) + open.length) % Math.max(1, open.length));
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (!loading && items[selected]) command(items[selected]!);
        return true;
      }
      return false;
    } }));
    return <div ref={list} role="listbox" aria-label="Mention people, agents, tasks, wikis or documents"
      className="deft-menu-surface max-h-[340px] w-[320px] max-w-[calc(100vw-24px)] overflow-y-auto p-1 text-[13px] text-[var(--on-surface)]">
      {loading && <div className="px-2.5 py-2 text-[var(--on-surface-variant)]">Searching…</div>}
      {error && <div role="alert" className="px-2.5 py-2 text-[var(--error)]">{error}</div>}
      {!loading && !error && !items.length && !handle && <div className="px-2.5 py-2 text-[var(--on-surface-variant)]">No matching references</div>}
      {!loading && items.map((item, i) => <div key={item.ref.resource_type + item.ref.resource_id}>
        {item.group !== items[i - 1]?.group && <div className="deft-label px-2.5 pb-1 pt-1.5">{item.group}</div>}
        <button type="button" role="option" aria-selected={selected === i} aria-disabled={item.ask_for_access ? true : undefined}
          className={`deft-menu-item w-full px-2.5 py-1.5 text-left ${item.ask_for_access ? '' : '!text-[var(--on-surface)]'} ${selected === i ? 'deft-option-chosen' : ''}`}
          onMouseDown={e => e.preventDefault()} onClick={() => { if (!item.ask_for_access) command(item); }}>
          <span className="block truncate">{item.label}</span>
          {note(item) && <span className="block truncate text-[12px] font-normal leading-4 text-[var(--outline)]">{note(item)}</span>}
        </button>
      </div>)}
      {handle && <AgentMentionHelp handle={handle} members={orgMembers} />}
    </div>;
  });
