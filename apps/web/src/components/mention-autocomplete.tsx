'use client';

import { Fragment, useEffect, useLayoutEffect, useState, useRef, useCallback, type CSSProperties } from 'react';
import { AgentMentionHelp } from './agent-mention-help';
import { api } from '@/lib/api';
import { isSignedInStill } from '@/lib/session-writer';
import { askForAccess } from '@/lib/agent-access';
import {
  broadcastMentionOptions, exactMentionFirst, findUnboundAiHandle, fitsMentionQuery, isWholeBroadcast, isWrittenOut, matchingMentionGroups, normalizedMemberAliases,
  type AiHandle, type MentionGroup, type MentionSelection,
} from '@/lib/mention-suggestions';
import { AtSign, Users } from 'lucide-react';
import { PersonAvatar } from './person-avatar';
import { AIBadge } from './ai-badge';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';

export type MentionMember = {
  id: string;
  name: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
  role?: string;
  agent_slug?: string | null;
  handle_aliases?: string[] | null;
  agent_wake_mode?: string | null;
  agent_is_active?: boolean | null;
  agent_runtime_kind?: string | null;
  agent_can_invoke?: boolean;
  agent_ask_for_access?: string | null;
  agent_channel_connected?: boolean | null;
};

type Member = MentionMember;

type ApiMember = Omit<Member, 'avatar_url'> & {
  avatar_url?: string | null;
  avatar?: string | null;
  agent_handle_aliases?: string[] | null;
};

export type MentionPickerModel = {
  humans: MentionMember[];
  agents: MentionMember[];
  unavailableAgents: MentionMember[];
  matchingGroups: MentionGroup[];
  specialOptions: Array<{ id: 'here' | 'all'; name: 'here' | 'all' }>;
  unboundAiHandle: AiHandle | null;
  /** The order the sections stand in; `channel` is @here and @all. */
  sections: Array<'humans' | 'agents' | 'groups' | 'channel'>;
  allOptions: MentionSelection[];
};

/**
 * Pure option-builder for the mention picker. Matches people and connected
 * agents by name, slug and aliases. Setup help is never a selectable option.
 */
export function buildMentionPickerModel(params: {
  query: string;
  members: MentionMember[];
  groups?: MentionGroup[];
  peopleOnly?: boolean;
  noBroadcast?: boolean;
  /** Left out of the list: Defty, where a mention of it is answered by nothing. */
  withoutUserId?: string | null;
}): MentionPickerModel {
  const query = params.query.trimStart().replace(/^@+/, '').toLowerCase();
  const peopleOnly = Boolean(params.peopleOnly);
  const noBroadcast = Boolean(params.noBroadcast);

  const members = params.members.filter((m) => m.id !== (params.withoutUserId ?? undefined));
  const namesOf = (m: MentionMember) => [m.name, ...(m.agent_slug ? [m.agent_slug] : []), ...normalizedMemberAliases(m)];
  const groupNames = (group: MentionGroup) => [group.handle, group.name];
  const broadcasts = peopleOnly ? [] : broadcastMentionOptions('', { directMessage: noBroadcast });
  const writtenOut = isWrittenOut(query, [
    ...members.flatMap(namesOf), ...(peopleOnly ? [] : params.groups ?? []).map((group) => group.handle), ...broadcasts,
  ]);
  const filtered = writtenOut ? [] : members.filter((m) => namesOf(m).some((name) => fitsMentionQuery(name, query)));

  // Partition by kind: humans first, agents second (incl. Defty + connected agents), groups, special last.
  const people = filtered.filter((m) => m.kind !== 'agent');
  const usable = filtered.filter((m) => m.kind === 'agent' && m.agent_can_invoke !== false);
  const unavailableAgents = filtered.filter((m) => m.kind === 'agent' && m.agent_can_invoke === false);

  const foundGroups = peopleOnly || writtenOut ? [] : matchingMentionGroups(params.groups ?? [], query);
  // What is called exactly as typed stands first, as in the native list.
  type Row = { section: MentionPickerModel['sections'][number]; member?: MentionMember; group?: MentionGroup; name?: 'here' | 'all' };
  const ordered = exactMentionFirst<Row>([
    people.map((member) => ({ section: 'humans', member })), usable.map((member) => ({ section: 'agents', member })), foundGroups.map((group) => ({ section: 'groups', group })),
  ], query, (row) => (row.member ? namesOf(row.member) : groupNames(row.group!)));
  const rows = ordered.flat();
  const humans = rows.flatMap((row) => (row.section === 'humans' ? [row.member!] : []));
  const agents = rows.flatMap((row) => (row.section === 'agents' ? [row.member!] : []));
  const matchingGroups = rows.flatMap((row) => row.group ?? []);

  const unboundAiHandle = peopleOnly ? null : findUnboundAiHandle(query, params.members);

  const specialOptions = peopleOnly
    ? []
    : broadcastMentionOptions(query, { directMessage: noBroadcast })
      .map((name) => ({ id: name, name }));

  // One order for what is drawn and what the keys pick: written out in full, @here or @all stands above the rest, else below it.
  const channel = specialOptions.map(({ name }): Row => ({ section: 'channel', name }));
  const inOrder = isWholeBroadcast(query) ? [...channel, ...rows] : [...rows, ...channel];
  const allOptions = inOrder.map(({ member, group, name }): MentionSelection => {
    if (member) return { type: 'person', id: member.id, name: member.name };
    return group ? { ...group, type: 'group' } : { type: 'person', id: name!, name: name! };
  });

  return {
    humans,
    agents,
    unavailableAgents,
    matchingGroups,
    specialOptions,
    unboundAiHandle,
    sections: [...new Set(inOrder.map((row) => row.section))],
    allOptions,
  };
}

function agentAvailabilityLabel(agent: Member, isDefty: boolean): string | null {
  if (isDefty) return null;
  if (agent.agent_is_active === false) return 'Paused';
  if (agent.agent_wake_mode === 'manual') return 'Manual pickup';
  if (agent.agent_wake_mode === 'external_chat' || agent.agent_wake_mode === 'webhook' || agent.agent_wake_mode === 'polling') {
    if (agent.agent_channel_connected === true) return 'Listener';
    if (agent.agent_channel_connected === false) return 'Offline';
    return 'Not connected';
  }
  // A guest is not told how it is woken, only whether it is there.
  if (agent.agent_channel_connected != null) return agent.agent_channel_connected ? 'Listener' : 'Offline';
  return null;
}

type Props = {
  query: string;
  onSelect: (selection: MentionSelection) => void;
  onClose: () => void;
  /** Reports how many options are listed, so the composer knows whether Enter/Tab belong to the popup. */
  onOptionCountChange?: (count: number) => void;
  /**
   * People only (a document comment, 6b final review I2): no groups and no @here or @all, which mean
   * nothing there, nor Defty, which answers no comment on a document. The people are the same list otherwise.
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
  /** Optional pre-seeded data (used by server-rendered tests; normal clients fetch live). */
  initialMembers?: MentionMember[];
  initialGroups?: MentionGroup[];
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
    role: member.role,
    agent_slug: member.agent_slug ?? null,
    handle_aliases: Array.isArray(member.handle_aliases)
      ? member.handle_aliases
      : Array.isArray(member.agent_handle_aliases)
        ? member.agent_handle_aliases
        : null,
    agent_wake_mode: member.agent_wake_mode ?? null,
    agent_is_active: member.agent_is_active ?? null,
    agent_runtime_kind: member.agent_runtime_kind ?? null,
    agent_can_invoke: member.agent_can_invoke,
    agent_ask_for_access: member.agent_ask_for_access ?? null,
    agent_channel_connected:
      typeof member.agent_channel_connected === 'boolean'
        ? member.agent_channel_connected
        : null,
  }));
}

/** One name in the list. The one the arrow keys or the pointer are on is the chosen row of every floating list. */
const optionClass = (current: boolean) =>
  `deft-menu-item flex w-full items-center gap-2.5 px-2 py-1 text-left text-[13px] !text-[var(--on-surface)]${current ? ' deft-option-chosen' : ''}`;

export function MentionAutocomplete({
  query,
  onSelect,
  onClose,
  onOptionCountChange,
  peopleOnly = false,
  noBroadcast = false,
  placement = 'above',
  initialMembers,
  initialGroups,
}: Props) {
  const deftyUserId = useDeftyUserId();
  const [members, setMembers] = useState<Member[] | undefined>(initialMembers);
  const [groups, setGroups] = useState<MentionGroup[]>(() => (peopleOnly ? [] : (initialGroups ?? [])));
  const sessionRef = useRef(api.getAccessToken());
  const [selectedIndex, setSelectedIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  // `auto` placement's measured side (F5); below until measured, before the first paint.
  const [measured, setMeasured] = useState<MentionListPlacement>({ side: 'below', maxHeight: null });

  useEffect(() => {
    let active = true;
    const session = api.getAccessToken();
    sessionRef.current = session;
    const current = () => active && isSignedInStill(session);
    async function load() {
      try {
        const res = await api.get('/api/members');
        if (res.ok) {
          const data = await res.json();
          const list: ApiMember[] = data.members || data || [];
          const normalized = normalizeMembers(list);
          if (current()) {
            setMembers(normalized);
          }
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
    if (!peopleOnly) {
      void loadGroups();
    }
    return () => { active = false; };
  }, [peopleOnly]);

  const {
    humans,
    agents,
    unavailableAgents,
    matchingGroups,
    specialOptions,
    unboundAiHandle: suggestedHandle,
    sections,
    allOptions,
  } = buildMentionPickerModel({
    query,
    members: members ?? [],
    groups,
    peopleOnly,
    noBroadcast,
    withoutUserId: peopleOnly ? deftyUserId : null,
  });
  const unboundAiHandle = members ? suggestedHandle : null;
  const select = useCallback((selection: MentionSelection) => {
    if (isSignedInStill(sessionRef.current)) onSelect(selection);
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
      if (!allOptions.length) return;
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

  if (allOptions.length === 0 && !unboundAiHandle && unavailableAgents.length === 0) return null;

  const size = { humans: humans.length, agents: agents.length, groups: matchingGroups.length, channel: specialOptions.length };
  /** Where a section begins in `allOptions`. */
  const start = (name: keyof typeof size) => sections.slice(0, sections.indexOf(name)).reduce((sum, before) => sum + size[before], 0);
  const drawn = {
    humans: () => humans.map((member, i) => (
      <button
        key={member.id}
        onClick={() => select({ type: 'person', id: member.id, name: member.name })}
        type="button"
        className={optionClass(selectedIndex === start('humans') + i)}
        onMouseEnter={() => setSelectedIndex(start('humans') + i)}
      >
        <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} size={24} fontSize={10} />
        <span className="min-w-0 truncate">{member.name}</span>
      </button>
    )),
    agents: () => agents.map((agent, i) => {
      const idx = start('agents') + i;
      const isDefty = agent.id === deftyUserId;
      const availability = agentAvailabilityLabel(agent, isDefty);
      return (
        <button
          key={agent.id}
          onClick={() => select({ type: 'person', id: agent.id, name: agent.name })}
          type="button"
          className={optionClass(selectedIndex === idx)}
          onMouseEnter={() => setSelectedIndex(idx)}
        >
          <PersonAvatar name={agent.name} avatarUrl={agent.avatar_url} kind={agent.kind} isDefty={isDefty} size={24} fontSize={10} />
          <span className="min-w-0">
            <span className="block truncate">{agent.name}</span>
            {agent.agent_slug && agent.agent_slug.toLowerCase() !== agent.name.toLowerCase() && (
              <span className="block truncate text-[11px] font-normal leading-4" style={{ color: 'var(--outline)' }}>
                @{agent.agent_slug}
              </span>
            )}
          </span>
          <span className="ml-auto flex items-center gap-1.5 flex-shrink-0">
            {availability && (
              <span className="text-[11px] font-normal" style={{ color: 'var(--outline)' }}>{availability}</span>
            )}
            <AIBadge />
          </span>
        </button>
      );
    }),
    groups: () => matchingGroups.map((group, i) => {
      const idx = start('groups') + i;
      return (
        <button key={`group:${group.id}`} onClick={() => select({ ...group, type: 'group' })}
          type="button"
          className={optionClass(selectedIndex === idx)}
          onMouseEnter={() => setSelectedIndex(idx)}>
          <Users size={16} strokeWidth={1.5} className="mx-1 flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0"><span className="block truncate">@{group.handle}</span><span className="block truncate text-[12px] font-normal leading-4" style={{ color: 'var(--outline)' }}>{group.name}</span></span>
          <span className="ml-auto flex-shrink-0 text-[12px] font-normal" style={{ color: 'var(--outline)' }}>{group.member_count ?? 0} {group.member_count === 1 ? 'member' : 'members'}</span>
        </button>
      );
    }),
    channel: () => specialOptions.map((opt, i) => {
      const idx = start('channel') + i;
      return (
        <button
          key={opt.id}
          onClick={() => select({ type: 'person', id: opt.id, name: opt.name })}
          type="button"
          className={optionClass(selectedIndex === idx)}
          onMouseEnter={() => setSelectedIndex(idx)}
        >
          <div
            className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
          >
            {opt.id === 'here' ? (
              <AtSign size={12} strokeWidth={1.5} />
            ) : (
              <Users size={12} strokeWidth={1.5} />
            )}
          </div>
          <span>@{opt.name}</span>
          <span className="ml-auto flex-shrink-0 text-[12px] font-normal" style={{ color: 'var(--outline)' }}>
            {opt.id === 'here' ? 'Notify online' : 'Notify everyone'}
          </span>
        </button>
      );
    }),
  };
  const drawSection = (name: keyof typeof size) => {
    const before = sections[sections.indexOf(name) - 1];
    return (
      <Fragment key={name}>
        {before && (name !== 'groups' || before === 'channel') && <div className="mx-2 my-1 h-px" style={{ background: 'var(--ghost-border)' }} />}
        {drawn[name]()}
      </Fragment>
    );
  };
  const channelLast = sections.at(-1) === 'channel';

  return (
    <div
      ref={ref}
      data-placement={side}
      data-dock-popup=""
      className={`absolute ${side === 'below' ? 'top-full mt-1' : 'bottom-full mb-1'} left-0 ${unboundAiHandle ? 'w-[300px]' : 'w-[260px]'} max-w-full max-h-[240px] overflow-y-auto deft-menu-surface p-1 z-30`}
      style={{
        ...(maxHeight !== undefined ? { maxHeight } : {}),
        // It grows from the edge of the box it belongs to (motion 170).
        '--motion-origin': side === 'below' ? 'top left' : 'bottom left',
      } as CSSProperties}
    >
      {(channelLast ? sections.slice(0, -1) : sections).map(drawSection)}
      {unavailableAgents.map((agent) => (
        <div key={agent.id} aria-disabled="true" className="px-2 py-1.5 text-xs text-[var(--on-surface-variant)]">
          <span className="block truncate font-medium">{agent.name}</span>
          {askForAccess(agent)}
        </div>
      ))}
      {unboundAiHandle && members && <AgentMentionHelp handle={unboundAiHandle} members={members} onClose={onClose} />}
      {channelLast && drawSection('channel')}
    </div>
  );
}
