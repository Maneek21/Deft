'use client';
import { Hash, Lock } from 'lucide-react';
import type { AccessMode, ChannelChoice } from '@/lib/agent-posting-only';

// The Settings pages' own colours (globals.css and settings.module.css); the app defines no Tailwind theme
// colours, so its theme-colour utility classes draw nothing.
const MUTED = { color: 'var(--muted)' } as const;

export type EmployeeAccessFormProps = {
  employeeName: string;
  canEdit: boolean;
  mode: AccessMode;
  channels: ChannelChoice[];
  selected: ReadonlySet<string>;
  /** Listed channels this admin can't see; a save drops them. */
  hiddenListedCount: number;
  /** Shown instead of the default note when the form is read-only. */
  readOnlyNote?: string;
  saving?: boolean;
  onModeChange?: (mode: AccessMode) => void;
  onToggleChannel?: (id: string) => void;
  onSave?: () => void;
};

export type PostingChannelListProps = {
  channels: ChannelChoice[];
  selected: ReadonlySet<string>;
  hiddenListedCount?: number;
  onToggleChannel?: (id: string) => void;
};

/** The channels a "Post messages only" employee may post in, as a checklist. */
export function PostingChannelList({ channels, selected, hiddenListedCount = 0, onToggleChannel }: PostingChannelListProps) {
  const tickedHere = channels.filter((channel) => selected.has(channel.id)).length;
  return (
    <div className="mt-3 min-w-0 rounded-xl p-3" style={{ border: '1px solid var(--border)' }}>
      <div className="mb-2 text-xs font-medium" style={MUTED}>Channels it may post in</div>
      {channels.length === 0 ? (
        <p className="text-xs" style={MUTED}>No channels to choose from.</p>
      ) : (
        <ul className="max-h-64 space-y-1 overflow-y-auto">
          {channels.map((channel) => (
            <li key={channel.id}>
              <label className="deft-control deft-control-sm flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={selected.has(channel.id)}
                  onChange={() => onToggleChannel?.(channel.id)}
                />
                {channel.type === 'private' ? <Lock className="size-3.5" aria-label="Private" /> : <Hash className="size-3.5" aria-hidden />}
                <span className="min-w-0 truncate">{channel.name}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {tickedHere === 0 && <p className="mt-2 text-xs" style={MUTED}>With no channel ticked it can post nowhere.</p>}
      {hiddenListedCount > 0 && (
        <p className="mt-2 text-xs" style={MUTED}>
          {hiddenListedCount === 1 ? "1 channel on its list isn't" : `${hiddenListedCount} channels on its list aren't`} shown here
          {' '}(a private channel you&apos;re not in, or an archived one); saving removes {hiddenListedCount === 1 ? 'it' : 'them'}.
        </p>
      )}
    </div>
  );
}

const TITLE = <h2 className="mb-3 text-base font-semibold text-[var(--on-surface)]">What this agent can do</h2>;

/** The "What this agent can do" choice, with its channel checklist. */
export function EmployeeAccessForm(props: EmployeeAccessFormProps) {
  const { employeeName, canEdit, mode, channels, selected, hiddenListedCount, saving } = props;
  if (!canEdit) {
    return (
      <section className="deft-soft-card min-w-0 p-5 text-sm" aria-label="What this agent can do">
        {TITLE}
        <div className="font-medium">
          {mode === 'post_only' ? 'Post messages only' : 'Everything its trust level allows'}
        </div>
        <p className="mt-1" style={MUTED}>
          {mode === 'post_only'
            ? `${employeeName} can post only in ${selected.size === 0 ? 'the channels chosen for it' : selected.size === 1 ? '1 channel' : `${selected.size} channels`}. It can't read messages, see people or change tasks.`
            : `${employeeName} can use the tools its trust level allows.`}
        </p>
        <p className="mt-2 text-xs" style={MUTED}>{props.readOnlyNote ?? 'Only workspace owners and admins can change this.'}</p>
      </section>
    );
  }
  return (
    <section className="deft-soft-card min-w-0 p-5 text-sm" aria-label="What this agent can do">
      {TITLE}
      <fieldset className="space-y-3">
        <legend className="sr-only">What this agent can do</legend>
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="employee-access"
            value="everything"
            checked={mode === 'everything'}
            onChange={() => props.onModeChange?.('everything')}
            className="mt-1"
          />
          <span>
            <span className="font-medium">Everything its trust level allows</span>
            <span className="block text-xs" style={MUTED}>Today&apos;s tools: reading, posting and changing work, with approvals as its trust level sets.</span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="employee-access"
            value="post_only"
            checked={mode === 'post_only'}
            onChange={() => props.onModeChange?.('post_only')}
            className="mt-1"
          />
          <span>
            <span className="font-medium">Post messages only</span>
            <span className="block text-xs" style={MUTED}>
              It can post only in the channels you tick. It can&apos;t read messages, see people or change tasks.
            </span>
          </span>
        </label>
      </fieldset>

      {mode === 'post_only' && (
        <PostingChannelList
          channels={channels}
          selected={selected}
          hiddenListedCount={hiddenListedCount}
          onToggleChannel={props.onToggleChannel}
        />
      )}

      <ul className="mt-3 list-disc space-y-0.5 pl-5 text-xs" style={MUTED}>
        <li>This covers the agent, not one key: every key it has and its channel connection.</li>
        <li>Saving replaces any tools switched off another way.</li>
        <li>Anything it was sent before you switch can&apos;t be called back.</li>
      </ul>

      <button
        type="button"
        onClick={() => props.onSave?.()}
        disabled={saving}
        className="deft-btn deft-btn-primary mt-4"
      >
        {saving ? 'Saving…' : 'Save'}
      </button>
    </section>
  );
}
