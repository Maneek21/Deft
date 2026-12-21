'use client';

import { useEffect, useLayoutEffect, useState, useRef, useCallback, type CSSProperties } from 'react';
import Link from 'next/link';
import { api, isSameWebSession } from '@/lib/api';
import { askForAccess } from '@/lib/agent-access';
import { broadcastMentionOptions, matchingMentionGroups, type MentionGroup, type MentionSelection } from '@/lib/mention-suggestions';
import { AtSign, Users } from 'lucide-react';
import { PersonAvatar } from './person-avatar';
import { AIBadge } from './ai-badge';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';

export type MentionMember = {
  id: string;
  name: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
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

const COMMON_UNBOUND_AI_HANDLES = ['claude', 'chatgpt'] as const;

function normalizeHandleToken(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : '';
}

function normalizedMemberAliases(member: MentionMember): string[] {
  if (!Array.isArray(member.handle_aliases)) return [];
  return member.handle_aliases
    .map((alias) => normalizeHandleToken(alias))
    .filter((alias) => alias.length > 0);
}

export type MentionPickerModel = {
  humans: MentionMember[];
  agents: MentionMember[];
  unavailableAgents: MentionMember[];
  matchingGroups: MentionGroup[];
  specialOptions: Array<{ id: 'here' | 'all'; name: 'here' | 'all' }>;
  unboundAiHandle: (typeof COMMON_UNBOUND_AI_HANDLES)[number] | null;
  allOptions: MentionSelection[];
};

/**
 * Pure option-builder for the mention picker. Matches people and connected
 * agents (by name, slug, and handle_aliases) and shows honest setup guidance
 * when typing `@claude` or `@chatgpt` without a matching member or connected
 * agent employee.
 */
export function buildMentionPickerModel(params: {
  query: string;
  members: MentionMember[];
  groups?: MentionGroup[];
  peopleOnly?: boolean;
  noBroadcast?: boolean;
}): MentionPickerModel {
  const lowerQuery = params.query.trim().replace(/^@+/, '').toLowerCase();
  const peopleOnly = Boolean(params.peopleOnly);
  const noBroadcast = Boolean(params.noBroadcast);

  const filtered = params.members.filter((m) =>
    m.name.toLowerCase().includes(lowerQuery)
    || (m.agent_slug?.toLowerCase().includes(lowerQuery) ?? false)
    || normalizedMemberAliases(m).some((alias) => alias.includes(lowerQuery)),
  );

  // Partition by kind: humans first, agents second (incl. Defty + connected agents), groups, special last.
  const humans = filtered.filter((m) => m.kind !== 'agent');
  const agents = filtered.filter((m) => m.kind === 'agent' && m.agent_can_invoke !== false);
  const unavailableAgents = filtered.filter((m) => m.kind === 'agent' && m.agent_can_invoke === false);

  const matchingGroups = peopleOnly ? [] : matchingMentionGroups(params.groups ?? [], params.query);

  const unboundAiHandle = !peopleOnly && lowerQuery.length >= 3
    ? COMMON_UNBOUND_AI_HANDLES.find(
      (handle) =>
        handle.startsWith(lowerQuery)
        && !params.members.some(
          (m) =>
            normalizeHandleToken(m.name) === handle
            || normalizeHandleToken(m.agent_slug) === handle
            || normalizedMemberAliases(m).includes(handle),
        ),
    ) ?? null
    : null;

  const specialOptions = peopleOnly
    ? []
    : broadcastMentionOptions(params.query, { directMessage: noBroadcast })
      .map((name) => ({ id: name, name }));

  const allOptions: MentionSelection[] = [
    ...[...humans, ...agents].map((member) => ({ type: 'person' as const, id: member.id, name: member.name })),
    ...matchingGroups.map((group) => ({ ...group, type: 'group' as const })),
    ...specialOptions.map((option) => ({ ...option, type: 'person' as const })),
  ];

  return {
    humans,
    agents,
    unavailableAgents,
    matchingGroups,
    specialOptions,
    unboundAiHandle,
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
  const [members, setMembers] = useState<Member[]>(() => initialMembers ?? []);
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
    const current = () => active && isSameWebSession(session, api.getAccessToken());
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
    unboundAiHandle,
    allOptions,
  } = buildMentionPickerModel({
    query,
    members,
    groups,
    peopleOnly,
    noBroadcast,
  });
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

  if (allOptions.length === 0 && !unboundAiHandle && unavailableAgents.length === 0) return null;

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
      {humans.map((member, i) => (
        <button
          key={member.id}
          onClick={() => select({ type: 'person', id: member.id, name: member.name })}
          type="button"
          className={optionClass(selectedIndex === i)}
          onMouseEnter={() => setSelectedIndex(i)}
        >
          <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} size={24} fontSize={10} />
          <span className="min-w-0 truncate">{member.name}</span>
        </button>
      ))}
      {agents.length > 0 && humans.length > 0 && (
        <div className="mx-2 my-1 h-px" style={{ background: 'var(--ghost-border)' }} />
      )}
      {agents.map((agent, i) => {
        const idx = humans.length + i;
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
      })}
      {unavailableAgents.map((agent) => (
        <div key={agent.id} aria-disabled="true" className="px-2 py-1.5 text-xs text-[var(--on-surface-variant)]">
          <span className="block truncate font-medium">{agent.name}</span>
          {askForAccess(agent)}
        </div>
      ))}
      {unboundAiHandle && (
        <div
          data-unbound-ai-guidance={unboundAiHandle}
          className="mx-1 my-1 rounded-md p-2 text-[12px] leading-snug space-y-1.5"
          style={{ background: 'var(--surface-container)', color: 'var(--on-surface-variant)' }}
        >
          <p className="font-medium" style={{ color: 'var(--on-surface)' }}>
            @{unboundAiHandle} isn&apos;t connected as a workspace agent yet.
          </p>
          <div className="space-y-1">
            <Link
              href="/settings/mcp-access"
              onClick={onClose}
              className="block rounded-md px-2 py-1.5 no-underline transition-colors hover:bg-[var(--surface-container-high)]"
              style={{ border: '1px solid var(--ghost-border)' }}
            >
              <span className="block text-[12px] font-medium" style={{ color: 'var(--primary)' }}>
                Use Deft inside Claude / ChatGPT (Personal MCP)
              </span>
              <span className="block text-[11px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
                Uses your own subscription; prompt from inside the Claude/ChatGPT app
              </span>
            </Link>
            <Link
              href="/settings/agent-employees/create"
              onClick={onClose}
              className="block rounded-md px-2 py-1.5 no-underline transition-colors hover:bg-[var(--surface-container-high)]"
              style={{ border: '1px solid var(--ghost-border)' }}
            >
              <span className="block text-[12px] font-medium" style={{ color: 'var(--primary)' }}>
                Put Claude / ChatGPT on call here (Connected Agent)
              </span>
              <span className="block text-[11px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
                Connect a Claude Code, Codex, or bridge runtime so it replies in channels &amp; tasks
              </span>
            </Link>
          </div>
        </div>
      )}
      {matchingGroups.map((group, i) => {
        const idx = humans.length + agents.length + i;
        return (
          <button key={`group:${group.id}`} onClick={() => select({ ...group, type: 'group' })}
            type="button"
            className={optionClass(selectedIndex === idx)}
            onMouseEnter={() => setSelectedIndex(idx)}>
            <Users size={16} strokeWidth={1.5} className="mx-1 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0"><span className="block truncate">@{group.handle}</span><span className="block truncate text-[12px] font-normal leading-4" style={{ color: 'var(--outline)' }}>{group.name}</span></span>
            <span className="ml-auto flex-shrink-0 text-[12px] font-normal" style={{ color: 'var(--outline)' }}>{group.member_count ?? 0} members</span>
          </button>
        );
      })}
      {specialOptions.length > 0 && (humans.length > 0 || agents.length > 0 || matchingGroups.length > 0) && (
        <div className="mx-2 my-1 h-px" style={{ background: 'var(--ghost-border)' }} />
      )}
      {specialOptions.map((opt, i) => {
        const idx = humans.length + agents.length + matchingGroups.length + i;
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
      })}
    </div>
  );
}
