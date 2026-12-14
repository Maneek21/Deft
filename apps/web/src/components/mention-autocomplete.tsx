'use client';

import { useEffect, useLayoutEffect, useState, useRef, useCallback } from 'react';
import { api, isSameWebSession } from '@/lib/api';
import { broadcastMentionOptions, matchingMentionGroups, type MentionGroup, type MentionSelection } from '@/lib/mention-suggestions';
import { AtSign, Users } from 'lucide-react';
import { PersonAvatar } from './person-avatar';
import { AIBadge } from './ai-badge';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';

type Member = {
  id: string;
  name: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
};

type ApiMember = Omit<Member, 'avatar_url'> & { avatar_url?: string | null; avatar?: string | null };

type Props = {
  query: string;
  onSelect: (selection: MentionSelection) => void;
  onClose: () => void;
  /** Reports how many options are listed, so the composer knows whether Enter/Tab belong to the popup. */
  onOptionCountChange?: (count: number) => void;
  /**
   * People only (a document comment, 6b final review I2): no groups and no @here or @all, which mean
   * nothing there. The people are the same list either way.
   */
  peopleOnly?: boolean;
  /** A direct message or group DM (M2): no @here or @all; people and groups as usual. */
  noBroadcast?: boolean;
  /**
   * Where the list opens: above the composer (chat, the default), below it, or `auto` (a document comment's
   * composer, browser re-check F5): below when the list fits there, above when it doesn't, else the side with more
   * room, always inside the visible part of the composer's scrolling sheet (see mentionListPlacement).
   */
  placement?: 'above' | 'below' | 'auto';
};

/** The gap between the composer and the list (mt-1 or mb-1), and the list's tallest (max-h-[240px]). */
const LIST_GAP = 4;
const LIST_MAX = 240;
/** The least a list squeezed into a small room is given: about one option. */
const LIST_MIN = 44;

export type MentionListPlacement = { side: 'above' | 'below'; maxHeight: number | null };

/**
 * Where an `auto` list opens, from the composer's top and bottom, the visible area's top and bottom (all in
 * viewport pixels) and the list's natural height: below when it fits there, else above when it fits there, else
 * the side with more room, the list then shortened to that room (it scrolls).
 */
export function mentionListPlacement(anchor: { top: number; bottom: number }, visible: { top: number; bottom: number }, natural: number): MentionListPlacement {
  const below = visible.bottom - anchor.bottom - LIST_GAP;
  const above = anchor.top - visible.top - LIST_GAP;
  if (below >= natural) return { side: 'below', maxHeight: null };
  if (above >= natural) return { side: 'above', maxHeight: null };
  const side = above > below ? 'above' : 'below';
  return { side, maxHeight: Math.max(LIST_MIN, Math.floor(Math.max(above, below))) };
}

/** The nearest ancestor of `el` that scrolls vertically (the Comments sheet or panel), or null. */
function scrollingAncestor(el: HTMLElement | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') return node;
  }
  return null;
}

/**
 * What of the page the list may use: the composer's scrolling ancestor intersected with the visual viewport
 * (`window.visualViewport`, so an on-screen keyboard counts; otherwise the window's height).
 */
function visibleArea(anchor: HTMLElement): { top: number; bottom: number } {
  const viewport = window.visualViewport;
  const top = viewport ? viewport.offsetTop : 0;
  const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
  const scroller = scrollingAncestor(anchor);
  if (!scroller) return { top, bottom };
  const rect = scroller.getBoundingClientRect();
  return { top: Math.max(top, rect.top), bottom: Math.min(bottom, rect.bottom) };
}

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function normalizeMembers(list: ApiMember[]): Member[] {
  return list.map((member) => ({
    id: member.id,
    name: member.name,
    avatar_url: member.avatar_url ?? member.avatar ?? null,
    kind: member.kind,
  }));
}

export function MentionAutocomplete({ query, onSelect, onClose, onOptionCountChange, peopleOnly = false, noBroadcast = false, placement = 'above' }: Props) {
  const deftyUserId = useDeftyUserId();
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<MentionGroup[]>([]);
  const sessionRef = useRef(api.getAccessToken());
  const [selectedIndex, setSelectedIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  // `auto` placement's measured side (F5); below until measured, before the first paint.
  const [measured, setMeasured] = useState<MentionListPlacement>({ side: 'below', maxHeight: null });

  useEffect(() => {
    let active = true;
    const session = api.getAccessToken();
    sessionRef.current = session;
    const current = () => active && isSameWebSession(session, api.getAccessToken());
    async function load() {
      try {
        const res = await api.get('/api/members');
        if (res.ok) {
          const data = await res.json();
          const list: ApiMember[] = data.members || data || [];
          const normalized = normalizeMembers(list);
          if (current()) setMembers(normalized);
        }
      } catch {
        // ignore
      }
    }
    async function loadGroups() {
      try {
        const res = await api.get('/api/groups');
        if (res.ok) {
          const data = await res.json();
          if (current()) setGroups(Array.isArray(data) ? data : []);
        }
      } catch {
        // Member selection remains available when group discovery fails.
      }
    }
    void load();
    if (!peopleOnly) void loadGroups();
    return () => { active = false; };
  }, [peopleOnly]);

  const lowerQuery = query.toLowerCase();
  const filtered = members.filter((m) =>
    m.name.toLowerCase().includes(lowerQuery)
  );

  // Partition by kind: humans first, agents second (incl. Defty + BYOA), special last.
  const humans = filtered.filter((m) => m.kind !== 'agent');
  const agents = filtered.filter((m) => m.kind === 'agent');
  const matchingGroups = peopleOnly ? [] : matchingMentionGroups(groups, query);

  const specialOptions = peopleOnly ? [] : broadcastMentionOptions(query, { directMessage: noBroadcast })
    .map((name) => ({ id: name, name }));

  const allOptions: MentionSelection[] = [
    ...[...humans, ...agents].map((member) => ({ type: 'person' as const, id: member.id, name: member.name })),
    ...matchingGroups.map((group) => ({ ...group, type: 'group' as const })),
    ...specialOptions.map((option) => ({ ...option, type: 'person' as const })),
  ];
  const select = useCallback((selection: MentionSelection) => {
    if (isSameWebSession(sessionRef.current, api.getAccessToken())) onSelect(selection);
    else onClose();
  }, [onSelect, onClose]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // A key that confirms an IME composition is not a pick.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(0, Math.min(prev + 1, allOptions.length - 1)));
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        // With nothing to pick, leave the key alone: Enter sends, Tab moves
        // focus. Shift+Enter is a newline.
        const option = allOptions[selectedIndex];
        if (option) {
          e.preventDefault();
          select(option);
        }
      }
    },
    [allOptions, selectedIndex, select, onClose]
  );

  const optionCount = allOptions.length;
  useEffect(() => {
    onOptionCountChange?.(optionCount);
  }, [optionCount, onOptionCountChange]);
  useEffect(() => () => onOptionCountChange?.(0), [onOptionCountChange]);

  // `auto`: measured when the list opens and when its options change, and again when the visual viewport (an
  // on-screen keyboard), the window or the sheet moves.
  const measure = useCallback(() => {
    const list = ref.current;
    const anchor = list?.parentElement;
    if (!list || !anchor) return;
    const box = anchor.getBoundingClientRect();
    const natural = Math.min(LIST_MAX, list.scrollHeight + (list.offsetHeight - list.clientHeight));
    const next = mentionListPlacement(box, visibleArea(anchor), natural);
    setMeasured((current) => (current.side === next.side && current.maxHeight === next.maxHeight ? current : next));
  }, []);
  useBrowserLayoutEffect(() => {
    if (placement === 'auto') measure();
  }, [placement, optionCount, measure]);
  useEffect(() => {
    if (placement !== 'auto' || optionCount === 0) return;
    const viewport = window.visualViewport;
    const scroller = scrollingAncestor(ref.current?.parentElement ?? null);
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    scroller?.addEventListener('scroll', measure, { passive: true });
    return () => {
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      scroller?.removeEventListener('scroll', measure);
    };
  }, [placement, optionCount, measure]);
  const side = placement === 'auto' ? measured.side : placement;
  const maxHeight = placement === 'auto' && measured.maxHeight !== null ? measured.maxHeight : undefined;

  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  if (allOptions.length === 0) return null;

  return (
    <div
      ref={ref}
      data-placement={side}
      data-dock-popup=""
      className={`absolute ${side === 'below' ? 'top-full mt-1' : 'bottom-full mb-1'} left-0 w-[260px] max-w-full max-h-[240px] overflow-y-auto rounded-xl py-1 z-30`}
      style={{
        ...(maxHeight !== undefined ? { maxHeight } : {}),
        background: 'var(--card-bg)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--shadow-md)',
      }}
    >
      {humans.map((member, i) => (
        <button
          key={member.id}
          onClick={() => select({ type: 'person', id: member.id, name: member.name })}
          className="w-full text-left px-3 py-2 flex items-center gap-2.5 text-[13px]"
          style={{
            background: selectedIndex === i ? 'var(--hover-tint)' : 'transparent',
            color: 'var(--foreground)',
            fontFamily: 'var(--font-body)',
          }}
          onMouseEnter={() => setSelectedIndex(i)}
        >
          <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} size={24} fontSize={10} />
          <span>{member.name}</span>
        </button>
      ))}
      {agents.length > 0 && humans.length > 0 && (
        <div className="mx-3 my-1 h-px" style={{ background: 'var(--border)' }} />
      )}
      {agents.map((agent, i) => {
        const idx = humans.length + i;
        return (
          <button
            key={agent.id}
            onClick={() => select({ type: 'person', id: agent.id, name: agent.name })}
            className="w-full text-left px-3 py-2 flex items-center gap-2.5 text-[13px]"
            style={{
              background: selectedIndex === idx ? 'var(--hover-tint)' : 'transparent',
              color: 'var(--foreground)',
              fontFamily: 'var(--font-body)',
            }}
            onMouseEnter={() => setSelectedIndex(idx)}
          >
            <PersonAvatar name={agent.name} avatarUrl={agent.avatar_url} kind={agent.kind} isDefty={agent.id === deftyUserId} size={24} fontSize={10} />
            <span>{agent.name}</span>
            <AIBadge className="ml-auto" />
          </button>
        );
      })}
      {matchingGroups.map((group, i) => {
        const idx = humans.length + agents.length + i;
        return (
          <button key={`group:${group.id}`} onClick={() => select({ ...group, type: 'group' })}
            className="w-full text-left px-3 py-2 flex items-center gap-2.5 text-[13px]"
            style={{ background: selectedIndex === idx ? 'var(--hover-tint)' : 'transparent', color: 'var(--foreground)' }}
            onMouseEnter={() => setSelectedIndex(idx)}>
            <Users size={18} />
            <span><span className="block">@{group.handle}</span><span className="text-[11px]" style={{ color: 'var(--muted)' }}>{group.name}</span></span>
            <span className="text-[11px] ml-auto" style={{ color: 'var(--muted)' }}>{group.member_count ?? 0} members</span>
          </button>
        );
      })}
      {specialOptions.length > 0 && (humans.length > 0 || agents.length > 0 || matchingGroups.length > 0) && (
        <div className="mx-3 my-1 h-px" style={{ background: 'var(--border)' }} />
      )}
      {specialOptions.map((opt, i) => {
        const idx = humans.length + agents.length + matchingGroups.length + i;
        return (
          <button
            key={opt.id}
            onClick={() => select({ type: 'person', id: opt.id, name: opt.name })}
            className="w-full text-left px-3 py-2 flex items-center gap-2.5 text-[13px]"
            style={{
              background: selectedIndex === idx ? 'var(--hover-tint)' : 'transparent',
              color: 'var(--foreground)',
              fontFamily: 'var(--font-body)',
            }}
            onMouseEnter={() => setSelectedIndex(idx)}
          >
            <div
              className="w-6 h-6 rounded-full flex items-center justify-center"
              style={{ background: 'var(--surface)', color: 'var(--muted)' }}
            >
              {opt.id === 'here' ? (
                <AtSign size={12} strokeWidth={1.5} />
              ) : (
                <Users size={12} strokeWidth={1.5} />
              )}
            </div>
            <span>@{opt.name}</span>
            <span className="text-[11px] ml-auto" style={{ color: 'var(--muted)' }}>
              {opt.id === 'here' ? 'Notify online' : 'Notify everyone'}
            </span>
          </button>
        );
      })}
    </div>
  );
}
