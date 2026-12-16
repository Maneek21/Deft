'use client';

// The chat header (DOCS-UI polish2 D1): the channel name, the Chat and Docs
// tabs and the channel's actions.
// - On a desktop (md and up) it is one row: the name with the topic, or else the
//   description, on a quiet line under it (170; not in a narrow pane), the tabs, then pins, members, the
//   notification level, the huddle slot, Catch up and Knowledge.
// - On a phone nothing may clip. One row: the name, the huddle and two
//   44 px icon actions: Catch up and "More". More starts with the topic and the
//   description, then holds the views (Chat
//   and Docs, the current one checked), then Members, Knowledge and the
//   notification level; there is no tab row. While Docs is open a small "Docs" chip follows
//   the name, and tapping it goes back to Chat.
// The notification level (#769) is how this channel notifies this person: All
// messages, Mentions only (direct mentions, plus @all, @here and @channel), or
// Mute. On a desktop it is an icon pill, the
// mute toggle's box, with the real select laid invisibly over it.
// The pins, members and level pills sit in a wrapper that hides on a phone: a
// `.deft-pill` sets its own display (globals.css, outside the Tailwind layers),
// so `hidden` on the pill itself never hid it.

import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { AtSign, Bell, BellOff, BookOpen, Hash, History, MoreHorizontal, Pin, Users } from 'lucide-react';
import { AppMenu } from './overlay-primitives';
import { SegmentedTabs } from './segmented-tabs';

export type ChatTab = 'chat' | 'docs';
export type NotifyLevel = 'all' | 'mentions' | 'nothing';

const TABS = [{ id: 'chat', label: 'Chat' }, { id: 'docs', label: 'Docs' }] as const;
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
  /** The pins' count opens and closes the pinned list. */
  pinsOpen: boolean;
  onTogglePins: () => void;
  pinsRef?: RefObject<HTMLButtonElement | null>;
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
  isDm, name, renameInput, onStartRename, topic, spaceDescription, activeTab, onTab, pinCount, pinsOpen, onTogglePins, pinsRef, memberCount, onMembers, notifyLevel, onNotifyLevel, huddle,
  recapLoading, onCatchUp, showKnowledge, onToggleKnowledge,
}: SpaceChatHeaderProps) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const isMuted = notifyLevel === 'nothing';
  const [LevelIcon, levelIcon] = LEVEL_ICONS[notifyLevel];
  const alerts = `${isDm ? 'Alerts' : 'Channel alerts'}: ${NOTIFY_LEVELS.find(([level]) => level === notifyLevel)?.[1]}`;
  // One quiet line says what the channel is for: its topic, or else its description. What is not shown is read by pointing
  // at the line, and on a phone in More.
  const about = isDm ? [] : [topic, spaceDescription].filter((line, index, lines): line is string => Boolean(line) && lines.indexOf(line) === index);
  return (
      /* The name with the quiet line under it, the tabs (desktop) and the actions. On a phone the views are in More. Where a
         panel leaves a tablet less room than one row needs, the actions go to a second one. A tablet held upright has just
         enough for one row: there the gaps close up and the name is smaller, so that it can still be read.
         With pins, under a finger, there is not: the actions go to the second row, and a long name leaves room for the tabs. */
      <div data-chat-header="" className={`@container relative flex min-h-[48px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 py-1 md:flex-nowrap md:gap-x-4 md:py-1.5 md:@min-[480px]:@max-[560px]:gap-x-2 md:@max-[480px]:flex-wrap ${pinCount > 0 ? 'md:pointer-coarse:@min-[480px]:@max-[560px]:flex-wrap' : ''}`}>
        {/* The name takes what is left of the first row on a phone, and its own width on a desktop. */}
        <div className={`flex min-w-0 flex-1 basis-0 flex-col md:flex-initial md:basis-auto ${pinCount > 0 ? 'md:pointer-coarse:@min-[480px]:@max-[560px]:max-w-[65%]' : ''}`}>
          <div className="flex min-w-0 items-center">
            {!isDm && <Hash size={18} strokeWidth={1.5} aria-hidden="true" className="mr-1 flex-shrink-0" style={{ color: 'var(--outline)' }} />}
            {renameInput ?? (
              // Polish2 r1 (review M3): a name too long for the row is cut short, so its tooltip carries the whole name,
              // then the rename hint.
              <h2
                className={`deft-place-title md:@min-[480px]:@max-[560px]:text-[1.0625rem]! min-w-0 truncate${onStartRename ? ' cursor-pointer' : ''}`}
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
                  data-active="true"
                  className="deft-pill"
                >
                  Docs
                </button>
              </span>
            )}
          </div>
          {/* Cut short; left out on a phone and in a narrow pane. */}
          {about.length > 0 && (
            <p className="hidden max-w-[420px] truncate text-[12px] leading-[16px] md:@min-[640px]:block" style={{ color: 'var(--outline)' }} title={about.join('\n')}>
              {about[0]}
            </p>
          )}
        </div>

        {/* Chat and Docs tabs (F13): inline on a desktop; on a phone they are in "More". */}
        <div data-chat-tabs="" className="hidden flex-shrink-0 md:block">
          <SegmentedTabs label="Chat and documents" items={TABS} value={activeTab} onChange={onTab} />
        </div>

        {/* Spacer (desktop: the name keeps its own width); where the pins need a second row, the break before it. */}
        <div className={`hidden flex-1 md:block ${pinCount > 0 ? 'md:pointer-fine:@min-[480px]:@max-[560px]:hidden md:pointer-coarse:@min-[480px]:@max-[560px]:basis-full' : 'md:@min-[480px]:@max-[560px]:hidden'}`} />

        {/* Pins, members and the notification level: desktop only; on a phone they are in "More". */}
        <div data-desktop-actions="" className="hidden flex-shrink-0 items-center gap-1.5 md:flex md:@min-[480px]:@max-[560px]:ml-auto">
          {pinCount > 0 && (
            <button ref={pinsRef} type="button" className="deft-pill tabular-nums"
              onClick={onTogglePins}
              aria-expanded={pinsOpen}
              aria-label={`${pinCount} pinned ${pinCount === 1 ? 'message' : 'messages'}`}
              style={{ color: 'var(--on-surface-variant)' }}
              title={`${pinCount} pinned ${pinCount === 1 ? 'message' : 'messages'}`}>
              <Pin size={14} strokeWidth={1.5} />
              <span>{pinCount}</span>
            </button>
          )}

          {/* Member count */}
          <button
            type="button"
            onClick={onMembers}
            className="deft-pill tabular-nums"
            style={{ color: 'var(--on-surface-variant)' }}
            title="View members"
          >
            <Users size={14} strokeWidth={1.5} />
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
            huddle and Catch up icons and accessible names, as on a phone. */}
        <div className="flex flex-shrink-0 items-center gap-1.5 @max-[640px]:[&>button>span]:hidden">
          {huddle}

          {/* Catch up */}
          <button
            type="button"
            onClick={onCatchUp}
            aria-label="Catch up on this space"
            title="Catch up"
            className="deft-pill"
            style={{ color: 'var(--on-surface-variant)' }}
            disabled={recapLoading}
            aria-busy={recapLoading}
          >
            <History size={14} strokeWidth={1.5} />
            <span className="hidden md:inline">{recapLoading ? 'Reading…' : 'Catch up'}</span>
          </button>

          {/* Knowledge: in "More" on a phone, where the name needs the room (a wrapper hides it, as for the pills above) */}
          <div className="hidden md:block">
            <button
              type="button"
              onClick={onToggleKnowledge}
              aria-label={showKnowledge ? 'Close knowledge panel' : 'Open knowledge panel'}
              className="deft-pill deft-pill-icon"
              data-active={showKnowledge}
              style={{ color: 'var(--on-surface-variant)' }}
              title="Knowledge"
            >
              <BookOpen size={14} strokeWidth={1.5} />
            </button>
          </div>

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
              header={about.length > 0 ? (
                <div className="space-y-1 text-[12px] leading-[16px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                  {about.map((line) => <p key={line}>{line}</p>)}
                </div>
              ) : undefined}
              items={[
                { label: 'Chat', checked: activeTab === 'chat', onSelect: () => onTab('chat') },
                { label: 'Docs', checked: activeTab === 'docs', onSelect: () => onTab('docs') },
                { label: memberCount === null ? 'Members' : `Members (${memberCount})`, icon: <Users size={14} strokeWidth={1.5} />, onSelect: onMembers, separatorBefore: true },
                { label: showKnowledge ? 'Close knowledge panel' : 'Open knowledge panel', icon: <BookOpen size={14} strokeWidth={1.5} />, onSelect: onToggleKnowledge },
                ...NOTIFY_LEVELS.map(([level, label], index) => ({
                  label, checked: notifyLevel === level, separatorBefore: index === 0, onSelect: () => onNotifyLevel(level),
                })),
              ]}
            />
          </div>
        </div>
      </div>
  );
}
