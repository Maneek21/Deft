'use client';

import { useEffect, useLayoutEffect, useState, useRef, useCallback, type CSSProperties } from 'react';
import Link from 'next/link';
import { api, isSameWebSession } from '@/lib/api';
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
  agent_wake_mode?: string | null;
  agent_is_active?: boolean | null;
  agent_runtime_kind?: string | null;
};

type Member = MentionMember;

type ApiMember = Omit<Member, 'avatar_url'> & { avatar_url?: string | null; avatar?: string | null };

export type WorkspaceHandleRouteSummary = {
  handle: string;
  provider: string;
  model: string | null;
  label: string;
  available: boolean;
  unavailable_reason?: string | null;
  defty_user_id: string | null;
};

const COMMON_UNBOUND_AI_HANDLES = ['claude', 'chatgpt'] as const;

function formatProviderLabel(provider: string): string {
  switch (provider.trim().toLowerCase()) {
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'openrouter':
      return 'OpenRouter';
    case 'ollama':
      return 'Ollama';
    default:
      return provider;
  }
}

export function workspaceRouteSubtitle(route: WorkspaceHandleRouteSummary): string {
  const providerLabel = formatProviderLabel(route.provider);
  const model = route.model?.trim();
  return model ? `${providerLabel} · ${model}` : route.label || providerLabel;
}

export function workspaceRouteAvailabilityLabel(route: WorkspaceHandleRouteSummary): string {
  if (route.available) return 'Ready';
  if (route.unavailable_reason?.toLowerCase().includes('ollama')) return 'Needs URL';
  if (route.unavailable_reason?.toLowerCase().includes('unavailable')) return 'Unavailable';
  return 'Needs key';
}

export type MentionPickerModel = {
  humans: MentionMember[];
  agents: MentionMember[];
  workspaceRoutes: WorkspaceHandleRouteSummary[];
  matchingGroups: MentionGroup[];
  specialOptions: Array<{ id: 'here' | 'all'; name: 'here' | 'all' }>;
  unboundAiHandle: (typeof COMMON_UNBOUND_AI_HANDLES)[number] | null;
  allOptions: MentionSelection[];
};

/**
 * Pure option-builder for the mention picker. Guarantees the picker agrees with
 * workspace `@handle` routing precedence:
 * 1. Human members and active agent employees always take precedence over any
 *    configured workspace handle route with the same handle.
 * 2. Configured workspace handle routes appear as selectable options (never as
 *    "not set up" warnings) outside `peopleOnly` contexts.
 * 3. Unconfigured `@claude`/`@chatgpt` handles still show honest setup guidance.
 */
export function buildMentionPickerModel(params: {
  query: string;
  members: MentionMember[];
  groups?: MentionGroup[];
  handleRoutes?: WorkspaceHandleRouteSummary[];
  peopleOnly?: boolean;
  noBroadcast?: boolean;
}): MentionPickerModel {
  const lowerQuery = params.query.toLowerCase();
  const peopleOnly = Boolean(params.peopleOnly);
  const noBroadcast = Boolean(params.noBroadcast);

  const filtered = params.members.filter((m) =>
    m.name.toLowerCase().includes(lowerQuery)
    || (m.agent_slug?.toLowerCase().includes(lowerQuery) ?? false),
  );

  // Partition by kind: humans first, agents second (incl. Defty + BYOA), workspace routes, groups, special last.
  const humans = filtered.filter((m) => m.kind !== 'agent');
  const agents = filtered.filter((m) => m.kind === 'agent');

  const collidingHandles = new Set<string>();
  for (const member of params.members) {
    if (member.kind !== 'agent') {
      const nameKey = member.name.trim().toLowerCase();
      if (nameKey) collidingHandles.add(nameKey);
    } else if (member.agent_is_active !== false) {
      const nameKey = member.name.trim().toLowerCase();
      if (nameKey) collidingHandles.add(nameKey);
      const slugKey = member.agent_slug?.trim().toLowerCase();
      if (slugKey) collidingHandles.add(slugKey);
    }
  }

  const seenRouteHandles = new Set<string>();
  const configuredRouteHandles = new Set<string>();
  const workspaceRoutes: WorkspaceHandleRouteSummary[] = [];

  if (!peopleOnly && Array.isArray(params.handleRoutes)) {
    for (const route of params.handleRoutes) {
      const handle = route.handle?.trim().toLowerCase();
      if (!handle || seenRouteHandles.has(handle)) continue;
      seenRouteHandles.add(handle);
      configuredRouteHandles.add(handle);
      if (collidingHandles.has(handle)) continue;

      const subtitle = workspaceRouteSubtitle(route).toLowerCase();
      const matches =
        handle.includes(lowerQuery)
        || route.label.toLowerCase().includes(lowerQuery)
        || route.provider.toLowerCase().includes(lowerQuery)
        || subtitle.includes(lowerQuery);
      if (matches) {
        workspaceRoutes.push({ ...route, handle });
      }
    }
  }

  const matchingGroups = peopleOnly ? [] : matchingMentionGroups(params.groups ?? [], params.query);

  const unboundAiHandle = !peopleOnly && lowerQuery.length >= 3
    ? COMMON_UNBOUND_AI_HANDLES.find(
      (handle) =>
        handle.startsWith(lowerQuery)
        && !configuredRouteHandles.has(handle)
        && !params.members.some(
          (m) => m.name.trim().toLowerCase() === handle || m.agent_slug?.trim().toLowerCase() === handle,
        ),
    ) ?? null
    : null;

  const specialOptions = peopleOnly
    ? []
    : broadcastMentionOptions(params.query, { directMessage: noBroadcast })
      .map((name) => ({ id: name, name }));

  // Workspace handle routes insert plain `@handle ` (via the group selection shape
  // handled by `mentionSelectionContent`), so the composer draft stays readable
  // and `normalizeChatMentions` routes the handle server-side without fake UUIDs.
  const allOptions: MentionSelection[] = [
    ...[...humans, ...agents].map((member) => ({ type: 'person' as const, id: member.id, name: member.name })),
    ...workspaceRoutes.map((route) => ({
      type: 'group' as const,
      id: `route:${route.handle}`,
      name: route.label,
      handle: route.handle,
    })),
    ...matchingGroups.map((group) => ({ ...group, type: 'group' as const })),
    ...specialOptions.map((option) => ({ ...option, type: 'person' as const })),
  ];

  return {
    humans,
    agents,
    workspaceRoutes,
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
    return 'Listener';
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
  initialHandleRoutes?: WorkspaceHandleRouteSummary[];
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
    agent_wake_mode: member.agent_wake_mode ?? null,
    agent_is_active: member.agent_is_active ?? null,
    agent_runtime_kind: member.agent_runtime_kind ?? null,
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
  initialHandleRoutes,
}: Props) {
  const deftyUserId = useDeftyUserId();
  const [members, setMembers] = useState<Member[]>(() => initialMembers ?? []);
  const [groups, setGroups] = useState<MentionGroup[]>(() => (peopleOnly ? [] : (initialGroups ?? [])));
  const [handleRoutes, setHandleRoutes] = useState<WorkspaceHandleRouteSummary[]>(() => (peopleOnly ? [] : (initialHandleRoutes ?? [])));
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
    if (peopleOnly) {
      setHandleRoutes([]);
    }
    async function load() {
      try {
        const res = await api.get('/api/members');
        if (res.ok) {
          const data = await res.json();
          const list: ApiMember[] = data.members || data || [];
          const normalized = normalizeMembers(list);
          if (current()) {
            setMembers(normalized);
            if (!peopleOnly && Array.isArray(data?.handle_routes)) {
              setHandleRoutes(data.handle_routes);
            }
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
    async function loadHandleRoutes() {
      try {
        const res = await api.get('/api/members/handle-routes');
        if (res.ok) {
          const data = await res.json();
          if (current() && Array.isArray(data?.handle_routes)) {
            setHandleRoutes(data.handle_routes);
          }
        }
      } catch {
        // Member selection remains available when workspace route discovery fails.
      }
    }
    void load();
    if (!peopleOnly) {
      void loadGroups();
      void loadHandleRoutes();
    }
    return () => { active = false; };
  }, [peopleOnly]);

  const {
    humans,
    agents,
    workspaceRoutes,
    matchingGroups,
    specialOptions,
    unboundAiHandle,
    allOptions,
  } = buildMentionPickerModel({
    query,
    members,
    groups,
    handleRoutes,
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

  if (allOptions.length === 0 && !unboundAiHandle) return null;

  return (
    <div
      ref={ref}
      data-placement={side}
      data-dock-popup=""
      className={`absolute ${side === 'below' ? 'top-full mt-1' : 'bottom-full mb-1'} left-0 w-[260px] max-w-full max-h-[240px] overflow-y-auto deft-menu-surface p-1 z-30`}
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
      {(agents.length > 0 || workspaceRoutes.length > 0) && humans.length > 0 && (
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
      {workspaceRoutes.length > 0 && (
        <>
          {agents.length > 0 && (
            <div className="mx-2 my-1 h-px" style={{ background: 'var(--ghost-border)' }} />
          )}
          <div
            className="px-2 pt-1 pb-0.5 text-[11px] font-medium"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            Workspace AI routes
          </div>
          {workspaceRoutes.map((route, i) => {
            const idx = humans.length + agents.length + i;
            const subtitle = workspaceRouteSubtitle(route);
            const availability = workspaceRouteAvailabilityLabel(route);
            return (
              <button
                key={`route:${route.handle}`}
                data-workspace-route={route.handle}
                onClick={() => select({ type: 'group', id: `route:${route.handle}`, name: route.label, handle: route.handle })}
                type="button"
                className={optionClass(selectedIndex === idx)}
                onMouseEnter={() => setSelectedIndex(idx)}
              >
                <div
                  className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full"
                  style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
                >
                  <AtSign size={12} strokeWidth={1.5} aria-hidden="true" />
                </div>
                <span className="min-w-0">
                  <span className="block truncate">@{route.handle}</span>
                  <span className="block truncate text-[11px] font-normal leading-4" style={{ color: 'var(--outline)' }}>
                    {subtitle}
                  </span>
                </span>
                <span
                  className="ml-auto flex-shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium"
                  title={route.unavailable_reason ?? undefined}
                  style={{
                    background: 'var(--surface-container-high)',
                    color: route.available ? 'var(--primary)' : 'var(--on-surface-variant)',
                  }}
                >
                  {availability}
                </span>
              </button>
            );
          })}
        </>
      )}
      {unboundAiHandle && (
        <div
          className="mx-1 my-1 rounded-md px-2 py-1.5 text-[12px] leading-snug"
          style={{ background: 'var(--surface-container)', color: 'var(--on-surface-variant)' }}
        >
          <p className="font-medium" style={{ color: 'var(--on-surface)' }}>
            @{unboundAiHandle} is not set up to answer inside Deft
          </p>
          <p className="mt-0.5 text-[11px]">
            Use Deft from your own app via{' '}
            <Link href="/settings/mcp-access" className="underline" onClick={onClose}>
              Personal AI connections
            </Link>{' '}
            (does not listen for @mentions here), or ask an admin in{' '}
            <Link href="/settings/ai" className="underline" onClick={onClose}>
              Settings &rarr; AI
            </Link>
            .
          </p>
        </div>
      )}
      {matchingGroups.map((group, i) => {
        const idx = humans.length + agents.length + workspaceRoutes.length + i;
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
      {specialOptions.length > 0 && (humans.length > 0 || agents.length > 0 || workspaceRoutes.length > 0 || matchingGroups.length > 0) && (
        <div className="mx-2 my-1 h-px" style={{ background: 'var(--ghost-border)' }} />
      )}
      {specialOptions.map((opt, i) => {
        const idx = humans.length + agents.length + workspaceRoutes.length + matchingGroups.length + i;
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
