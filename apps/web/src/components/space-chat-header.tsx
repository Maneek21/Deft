'use client';

// The chat header (DOCS-UI polish2 D1): the channel name, the Chat and Docs
// tabs and the channel's actions.
// - On a desktop (md and up) it is one row, as before: the name, the topic, the
//   tabs, then pins, members, the notification level, the huddle slot, Catch Up
//   and Knowledge.
// - On a phone nothing may clip. One row: the name and three 44 px icon
//   actions: Catch up, Knowledge and "More". More holds the views first (Chat
//   and Docs, the current one checked), then Members and the notification
//   level; there is no tab row. While Docs is open a small "Docs" chip follows
//   the name, and tapping it goes back to Chat.
// The notification level (#769) is how this channel notifies this person: All
// messages, Mentions only (direct mentions, plus @all, @here and @channel), or
// Mute. On a desktop it is an icon pill, the
// mute toggle's box, with the real select laid invisibly over it.
// The pins, members and level pills sit in a wrapper that hides on a phone: a
// `.deft-pill` sets its own display (globals.css, outside the Tailwind layers),
// so `hidden` on the pill itself never hid it.

import { useRef, useState, type ReactNode } from 'react';
import { AtSign, Bell, BellOff, BookOpen, Hash, MoreHorizontal, Pin, Sparkles, Users } from 'lucide-react';
import { AppMenu } from './overlay-primitives';

export type ChatTab = 'chat' | 'docs';
export type NotifyLevel = 'all' | 'mentions' | 'nothing';

const NOTIFY_LEVELS: ReadonlyArray<readonly [NotifyLevel, string]> = [['all', 'All messages'], ['mentions', 'Mentions only'], ['nothing', 'Mute']];
// The desktop pill's icon is the level.
const LEVEL_ICONS = { all: [Bell, 'bell'], mentions: [AtSign, 'at-sign'], nothing: [BellOff, 'bell-off'] } as const;

export type SpaceChatHeaderProps = {
  isDm: boolean;
  /** The channel's (or the DM's) name. */
  name: string;
  /** The rename input, drawn by the chat, while renaming; the name otherwise. */
  renameInput?: ReactNode;
  /** Only channel creators can start a rename by double-clicking the name. */
  onStartRename?: () => void;
  topic?: string | null;
  spaceDescription?: string | null;
  activeTab: ChatTab;
  onTab: (tab: ChatTab) => void;
  pinCount: number;
  /** The space's own member count; null while it loads, so no stale or 0 count shows. */
  memberCount: number | null;
  onMembers: () => void;
  /** How this channel notifies this person; "nothing" is Mute. */
  notifyLevel: NotifyLevel;
  onNotifyLevel: (level: NotifyLevel) => void;
  /** The huddle button, when huddles are on. */
  huddle?: ReactNode;
  recapLoading: boolean;
  onCatchUp: () => void;
  showKnowledge: boolean;
  onToggleKnowledge: () => void;
};

export function SpaceChatHeader({
  isDm, name, renameInput, onStartRename, topic, spaceDescription, activeTab, onTab, pinCount, memberCount, onMembers, notifyLevel, onNotifyLevel, huddle,
  recapLoading, onCatchUp, showKnowledge, onToggleKnowledge,
}: SpaceChatHeaderProps) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const isMuted = notifyLevel === 'nothing';
  const [LevelIcon, levelIcon] = LEVEL_ICONS[notifyLevel];
  const alerts = `${isDm ? 'Alerts' : 'Channel alerts'}: ${NOTIFY_LEVELS.find(([level]) => level === notifyLevel)?.[1]}`;
  return (
    <>
      {/* Row 1: channel name + topic + tabs (desktop) + actions. On a phone the views are in More. */}
      <div data-chat-header="" className="@container relative flex min-h-[48px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 py-1 md:h-[48px] md:flex-nowrap md:py-0">
        {!isDm && <Hash size={15} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />}
        {/* The name takes what is left of the first row on a phone, and its own width on a desktop. */}
        <div className="flex min-w-0 flex-1 basis-0 items-center md:flex-initial md:basis-auto">
          {renameInput ?? (
            // Polish2 r1 (review M3): a name too long for the row is cut short, so its tooltip carries the whole name, then
            // the rename hint.
            <h2
              className={`min-w-0 truncate text-[14px] font-semibold${onStartRename ? ' cursor-pointer' : ''}`}
              style={{ color: 'var(--on-surface)' }}
              onDoubleClick={onStartRename}
              title={onStartRename ? `${name}\nDouble-click to rename` : name}
            >
              {name}
            </h2>
          )}
          {/* Phone, in Docs: the chip that goes back to Chat. A wrapper hides it on a desktop (a .deft-pill sets its own
              display). */}
          {activeTab === 'docs' && (
            <span className="ml-1.5 flex flex-shrink-0 md:hidden">
              <button
                type="button"
                onClick={() => onTab('chat')}
                aria-label="Back to chat"
                title="Back to chat"
                data-docs-chip=""
                className="deft-pill"
                style={{ background: 'var(--accent-muted)', color: 'var(--primary)' }}
              >
                Docs
              </button>
            </span>
          )}
        </div>

        {/* Topic (truncated) */}
        {topic && !isDm && (
          <div className="hidden min-w-0 items-center md:@min-[640px]:flex">
            <span className="text-[11px] mx-1" style={{ color: 'var(--outline)' }}>|</span>
            <span className="text-[12px] truncate max-w-[200px] md:max-w-[300px]"
              style={{ color: 'var(--on-surface-variant)' }}
              title={topic}>
              {topic}
            </span>
          </div>
        )}

        {/* Chat and Docs tabs (F13): inline on a desktop; on a phone they are in "More". */}
        <div role="tablist" aria-label="Chat and documents" data-chat-tabs=""
          className="hidden flex-shrink-0 items-center gap-1.5 md:flex">
          {(['chat', 'docs'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              data-active={activeTab === tab}
              onClick={() => onTab(tab)}
              className="deft-pill ml-1 flex-shrink-0"
              // The selected tab is the shared active pill (white on --primary-container); the other keeps its colour.
              style={activeTab === tab ? undefined : { color: 'var(--on-surface-variant)' }}
            >
              {tab === 'chat' ? 'Chat' : 'Docs'}
            </button>
          ))}
        </div>

        {/* Spacer (desktop: the name keeps its own width) */}
        <div className="hidden flex-1 md:block" />

        {/* Pins, members and the notification level: desktop only; on a phone they are in "More". */}
        <div data-desktop-actions="" className="hidden flex-shrink-0 items-center gap-1.5 md:flex">
          {pinCount > 0 && (
            <button className="deft-pill items-center gap-1"
              style={{ color: 'var(--on-surface-variant)' }}
              title={`${pinCount} pinned messages`}>
              <Pin size={12} strokeWidth={1.5} />
              <span>{pinCount}</span>
            </button>
          )}

          {/* Member count */}
          <button
            onClick={onMembers}
            className="deft-pill items-center gap-1"
            style={{ color: 'var(--on-surface-variant)' }}
            title="View members"
          >
            <Users size={13} strokeWidth={1.5} />
            <span className="min-w-[1ch]">{memberCount ?? ''}</span>
          </button>

          {/* Notification level: the mute toggle's box (#769). The select lies invisibly over the pill, so a click
              anywhere on it opens the list; the pill rings while the select has focus. */}
          <label data-muted={isMuted ? 'true' : undefined} title={alerts}
            className="deft-pill deft-pill-icon relative items-center justify-center focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--primary-container)]"
            style={{ color: isMuted ? 'var(--status-red)' : 'var(--on-surface-variant)' }}>
            <LevelIcon data-icon={levelIcon} size={14} strokeWidth={1.5} />
            <select
              aria-label={alerts}
              value={notifyLevel}
              onChange={(event) => onNotifyLevel(event.target.value as NotifyLevel)}
              className="absolute inset-0 h-full w-full cursor-pointer text-base opacity-0"
            >
              {NOTIFY_LEVELS.map(([level, label]) => <option key={level} value={level}>{label}</option>)}
            </select>
          </label>
        </div>

        {/* The Knowledge panel can leave a narrow chat even on desktop. Keep the
            huddle and Catch Up icons and accessible names, as on a phone. */}
        <div className="flex flex-shrink-0 items-center gap-1.5 @max-[640px]:[&>button>span]:hidden">
          {huddle}

          {/* Catch Up */}
          <button
            onClick={onCatchUp}
            aria-label="Catch up on this space"
            title="Catch Up"
            className="deft-pill"
            style={{ background: 'var(--accent-muted)', color: 'var(--primary)' }}
            disabled={recapLoading}
          >
            <Sparkles size={14} strokeWidth={1.7} className={recapLoading ? 'animate-pulse' : ''} />
            <span className="hidden md:inline">{recapLoading ? 'Reading...' : 'Catch Up'}</span>
          </button>

          {/* Knowledge */}
          <button
            onClick={onToggleKnowledge}
            aria-label={showKnowledge ? 'Close knowledge panel' : 'Open knowledge panel'}
            className="deft-pill deft-pill-icon"
            style={{
              color: showKnowledge ? 'var(--primary)' : 'var(--on-surface-variant)',
              background: showKnowledge ? 'var(--accent-muted)' : undefined,
            }}
            title="Knowledge"
          >
            <BookOpen size={14} strokeWidth={1.5} />
          </button>

          {/* More (phone only): the views, then members and the notification level */}
          <div className="md:hidden">
            <button
              ref={moreRef}
              type="button"
              onClick={() => setMoreOpen((open) => !open)}
              aria-label="More channel actions"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              className="deft-pill deft-pill-icon"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <MoreHorizontal size={16} strokeWidth={1.5} />
            </button>
            <AppMenu
              open={moreOpen}
              onClose={() => setMoreOpen(false)}
              anchorRef={moreRef}
              ariaLabel="Channel actions"
              items={[
                { label: 'Chat', checked: activeTab === 'chat', onSelect: () => onTab('chat') },
                { label: 'Docs', checked: activeTab === 'docs', onSelect: () => onTab('docs') },
                { label: memberCount === null ? 'Members' : `Members (${memberCount})`, icon: <Users size={14} strokeWidth={1.5} />, onSelect: onMembers, separatorBefore: true },
                ...NOTIFY_LEVELS.map(([level, label], index) => ({
                  label, checked: notifyLevel === level, separatorBefore: index === 0, onSelect: () => onNotifyLevel(level),
                })),
              ]}
            />
          </div>
        </div>
      </div>

      {/* Row 2: Description (collapsible, only if exists) */}
      {spaceDescription && !isDm && (
        <div className="pb-2 -mt-1">
          <p className="text-[11px] truncate" style={{ color: 'var(--outline)' }}
            title={spaceDescription}>
            {spaceDescription}
          </p>
        </div>
      )}
    </>
  );
}
