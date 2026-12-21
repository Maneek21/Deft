// Platform-verified document editor keyboard shortcuts and in-app link
// navigation (Phase 1 row 5: LINKS).
//
// - Heading shortcuts:
//   * macOS: Cmd+Opt+1 / 2 / 3 (avoids macOS Cmd+Shift+3/4 screenshots)
//   * Windows / Linux: Ctrl+Shift+1 / 2 / 3 (avoids AltGr = Ctrl+Alt conflicts)
//   Matches `event.code` (`Digit1`/`Digit2`/`Digit3`) first because Option on
//   macOS and Shift on Windows/Linux alter `event.key`.
// - Cmd/Ctrl+K with non-empty text selected inside an editable document editor
//   opens the inline link popover and stops propagation so CommandPalette does
//   not also open. With an empty selection, Cmd/Ctrl+K passes through to Quick
//   Find.
// - Unmodified left-click on an internal `/d/<id>` link navigates in-app via
//   Next.js router instead of opening a new tab (priority 1100, ahead of
//   TipTap Link's priority 1000).

import { Extension, InputRule, type AnyExtension, type Node as TiptapNode } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { parseInternalDocumentHref } from './wiki-link';

/**
 * Strips StarterKit's inherited `Mod-Alt-1/2/3` Heading shortcuts so Windows /
 * Linux AltGr (`Ctrl+Alt`) combinations never toggle headings instead of typing
 * characters. Heading levels and all other StarterKit options stay unchanged;
 * `DocumentShortcuts` supplies the platform-verified heading bindings.
 */
export function stripInheritedHeadingShortcuts(starterKit: AnyExtension): AnyExtension {
  return (starterKit as Extension).extend({
    addExtensions() {
      const parent = this.parent?.() ?? [];
      return parent.map((child) => {
        if (child.name !== 'heading' && child.name !== 'codeBlock') return child;
        return (child as TiptapNode).extend({
          ...(child.name === 'heading' ? { addKeyboardShortcuts: () => ({}) } : {}),
          // These input rules replace the block's attributes. Keep its identity in the
          // same transaction, before UniqueID assigns a new one and other cursors lose it.
          addInputRules() {
            return (this.parent?.() ?? []).map((rule) => new InputRule({
              find: rule.find,
              undoable: rule.undoable,
              handler: (props) => {
                const { range, state } = props;
                const id = state.doc.resolve(range.from).parent.attrs.id;
                const result = rule.handler(props);
                if (result === null || !id) return result;
                const { tr } = state;
                const start = tr.doc.resolve(range.from);
                if (start.parent.type === this.type && !start.parent.attrs.id) tr.setNodeAttribute(start.before(), 'id', id);
              },
            }));
          },
        });
      });
    },
  });
}

export type KeyEventLike = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
};

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

/** True on macOS (including iPadOS reporting MacIntel); false on Windows/Linux/SSR. */
export function isMacPlatform(nav?: NavigatorLike | null): boolean {
  const source = nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : null);
  if (!source) return false;
  const platform = source.userAgentData?.platform || source.platform || '';
  if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
  if (/win|linux|android|cros/i.test(platform)) return false;
  return /mac os x|macintosh/i.test(source.userAgent || '');
}

const CODE_TO_LEVEL: Record<string, 1 | 2 | 3> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
};

const MAC_KEY_TO_LEVEL: Record<string, 1 | 2 | 3> = {
  '1': 1,
  '2': 2,
  '3': 3,
};

const SHIFT_KEY_TO_LEVEL: Record<string, 1 | 2 | 3> = {
  '1': 1,
  '2': 2,
  '3': 3,
  '!': 1,
  '@': 2,
  '#': 3,
};

/**
 * Resolves a keydown event to heading level 1/2/3 using platform-native
 * modifiers: Cmd+Opt+1/2/3 on macOS, Ctrl+Shift+1/2/3 on Windows/Linux.
 */
export function headingLevelForKeyEvent(event: KeyEventLike, isMac: boolean): 1 | 2 | 3 | null {
  if (event.isComposing) return null;
  if (isMac) {
    if (!event.metaKey || !event.altKey || event.ctrlKey || event.shiftKey) return null;
    return (event.code ? CODE_TO_LEVEL[event.code] : undefined) ?? MAC_KEY_TO_LEVEL[event.key] ?? null;
  }
  if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey) return null;
  return (event.code ? CODE_TO_LEVEL[event.code] : undefined) ?? SHIFT_KEY_TO_LEVEL[event.key] ?? null;
}

/** True for Cmd/Ctrl+K (without Shift/Alt/IME composition). */
export function isSelectionLinkShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'k';
}

function findInternalDocAnchor(root: HTMLElement, target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest('a[href]');
  if (!anchor || !root.contains(anchor)) return null;
  return parseInternalDocumentHref(anchor.getAttribute('href'));
}

export type DocumentShortcutsOptions = {
  onOpenLinkEditor?: () => void;
  onNavigateDocument?: (href: string) => void;
};

export const DocumentShortcuts = Extension.create<DocumentShortcutsOptions>({
  name: 'documentShortcuts',
  // Runs ahead of TipTap Link's click handler (priority 1000) so internal
  // `/d/<id>` links navigate in-app instead of opening a new tab.
  priority: 1100,

  addOptions() {
    return {
      onOpenLinkEditor: undefined,
      onNavigateDocument: undefined,
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const onOpenLinkEditor = this.options.onOpenLinkEditor;
    const onNavigateDocument = this.options.onNavigateDocument;

    return [
      new Plugin({
        key: new PluginKey('documentShortcuts'),
        props: {
          handleKeyDown: (view, event) => {
            if (!view.editable || event.isComposing) return false;

            const level = headingLevelForKeyEvent(event, isMacPlatform());
            if (level !== null) {
              event.preventDefault();
              event.stopPropagation();
              editor.chain().focus().toggleHeading({ level }).run();
              return true;
            }

            // Cmd/Ctrl+K with text selected opens the inline link popover and
            // stops propagation so CommandPalette does not also open.
            if (isSelectionLinkShortcut(event) && !view.state.selection.empty && onOpenLinkEditor) {
              event.preventDefault();
              event.stopPropagation();
              onOpenLinkEditor();
              return true;
            }

            return false;
          },
          handleClick: (view, _pos, event) => {
            if (!onNavigateDocument) return false;
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
            const href = findInternalDocAnchor(view.dom, event.target);
            if (!href) return false;
            event.preventDefault();
            onNavigateDocument(href);
            return true;
          },
          handleDOMEvents: {
            click: (view, event) => {
              // Covers read-only live view (e.g. view/comment role) where
              // TipTap Link's handleClick is inactive and native <a> navigation
              // would trigger a full page reload.
              if (view.editable || !onNavigateDocument) return false;
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
              const href = findInternalDocAnchor(view.dom, event.target);
              if (!href) return false;
              event.preventDefault();
              onNavigateDocument(href);
              return true;
            },
          },
        },
      }),
    ];
  },
});

export const DocumentReadOnlyLinkNav = Extension.create<{ onNavigateDocument?: (href: string) => void }>({
  name: 'documentReadOnlyLinkNav',
  priority: 1100,

  addOptions() {
    return { onNavigateDocument: undefined };
  },

  addProseMirrorPlugins() {
    const onNavigateDocument = this.options.onNavigateDocument;
    if (!onNavigateDocument) return [];
    return [
      new Plugin({
        key: new PluginKey('documentReadOnlyLinkNav'),
        props: {
          handleDOMEvents: {
            click: (view, event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
              const href = findInternalDocAnchor(view.dom, event.target);
              if (!href) return false;
              event.preventDefault();
              onNavigateDocument(href);
              return true;
            },
          },
        },
      }),
    ];
  },
});
