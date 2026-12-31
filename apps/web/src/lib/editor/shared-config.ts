import { StarterKitWithOwnClasses } from '@deft/doc-schema/own-classes';
import Placeholder from '@tiptap/extension-placeholder';
import type { Extensions } from '@tiptap/core';
import { SlashMenu } from './slash-menu-extension';
import { NativeMention } from './native-mention-extension';
import { TablePaste, WordPaste } from './word-paste';
import type { ChatCommandHandler, EditorSurface } from './commands';

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type EditorConfigOptions = {
  surface: EditorSurface;
  /** A function is asked each time the empty box is drawn. */
  placeholder?: string | (() => string);
  /** Override heading levels — default [1, 2, 3] */
  headingLevels?: HeadingLevel[];
  /** Disable specific StarterKit features, or the "/" menu. */
  disable?: Array<'link' | 'underline' | 'codeBlock' | 'heading' | 'slashMenu'>;
  /** Chat-surface side-effect dispatcher (mute, remind, task, etc.). */
  onChatCommand?: ChatCommandHandler;
  /** Optional live allowlist of chat command names (e.g. `['note']` in threads). Undefined keeps all commands. */
  chatCommandsOnly?: () => readonly string[] | undefined;
  /** Told whether the / or @ list is open with something to pick (for host Enter-key gating). */
  onMenuStateChange?: (takesKeys: boolean) => void;
  /** False in a direct message or group DM: the @ list offers no @here or @all (M2). */
  nativeMentionBroadcasts?: boolean;
  /** Told each person the @ list inserts (M2: the note on who won't be told). */
  onPersonTagged?: (id: string) => void;
  /** The room being written in, so that the @ list marks an agent that is not in it. */
  mentionSpaceId?: () => string | null | undefined;
};

/**
 * Build the base extension list shared by all Deft editor surfaces.
 *
 * Callers pass surface-specific extras (Mention, Image, etc.) by concatenating
 * to the result.
 */
export function createBaseExtensions(opts: EditorConfigOptions): Extensions {
  const disable = new Set(opts.disable ?? []);
  const headingLevels: HeadingLevel[] = opts.headingLevels ?? [1, 2, 3];

  return [
    StarterKitWithOwnClasses.configure({
      heading: disable.has('heading') ? false : { levels: headingLevels },
      codeBlock: disable.has('codeBlock')
        ? false
        : { HTMLAttributes: { class: 'deft-code-block' } },
      code: { HTMLAttributes: { class: 'deft-inline-code' } },
      ...(disable.has('link') ? { link: false as const } : {}),
      ...(disable.has('underline') ? { underline: false as const } : {}),
    }),
    WordPaste,
    TablePaste,
    Placeholder.configure({ placeholder: opts.placeholder ?? 'Type / for commands…' }),
    // Documents mount it in lib/editor/document-extensions.ts (their editor doesn't use this list); it is listed here so
    // every surface that offers @-references is named in one place (drives S3).
    ...(['chat', 'task', 'task-comment', 'document'].includes(opts.surface)
      ? [NativeMention.configure({ onMenuStateChange: opts.onMenuStateChange, surface: opts.surface,
        broadcasts: opts.nativeMentionBroadcasts, onPersonTagged: opts.onPersonTagged, spaceId: opts.mentionSpaceId })] : []),
    ...(disable.has('slashMenu') ? [] : [SlashMenu.configure({
      surface: opts.surface,
      onChatCommand: opts.onChatCommand,
      chatCommandsOnly: opts.chatCommandsOnly,
      onMenuStateChange: opts.onMenuStateChange,
    })]),
  ];
}
