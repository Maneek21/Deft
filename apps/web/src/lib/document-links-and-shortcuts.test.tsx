import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildWikiLinkItems,
  normalizeLinkHref,
  parseInternalDocumentHref,
  parseRecentDocuments,
  resolveWikiLinkPopupState,
  wikiLinkContent,
} from './editor/wiki-link';
import { resolveExtensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {
  headingLevelForKeyEvent,
  isMacPlatform,
  isSelectionLinkShortcut,
  stripInheritedHeadingShortcuts,
} from './editor/document-shortcuts';
import {
  isDocHistoryBackShortcut,
  isDocHistoryForwardShortcut,
  isEditableEventTarget,
  isNativeFormFieldTarget,
  isPrintShortcut,
  isQuickFindShortcut,
  isShortcutsHelpShortcut,
  isToggleSidebarShortcut,
} from './global-shortcuts';
import { DocumentHistoryStack, normalizeDocumentPath } from './document-history-nav';
import { MentionedInPill, mentionedInLabel } from '@/components/documents/mentioned-in-pill';
import { WikiLinkPopup } from '@/components/editor/wiki-link-popup';
import { KeyboardShortcutList, shortcutGroupsForPlatform } from '@/components/keyboard-shortcuts';

test('wiki-link helpers build deduped doc options and sub-page creation item', () => {
  const recent = parseRecentDocuments({
    documents: [
      { id: 'doc-self', title: 'Current doc', icon: null },
      { id: 'doc-1', title: 'Architecture', icon: '📐' },
      { id: 'doc-1', title: 'Architecture dup', icon: null },
      { id: 'doc-2', title: '   ', icon: null },
    ],
  });
  assert.deepEqual(recent.map((d) => [d.id, d.title, d.href]), [
    ['doc-self', 'Current doc', '/d/doc-self'],
    ['doc-1', 'Architecture', '/d/doc-1'],
    ['doc-2', 'Untitled', '/d/doc-2'],
  ]);

  const emptyQueryItems = buildWikiLinkItems({
    docs: recent,
    query: '   ',
    currentDocumentId: 'doc-self',
    canCreateSubpage: true,
  });
  assert.deepEqual(
    emptyQueryItems.map((i) => (i.kind === 'doc' ? `doc:${i.id}` : `create:${i.title}`)),
    ['doc:doc-1', 'doc:doc-2'],
    'excludes current doc and omits create option on empty query',
  );

  const searchItems = buildWikiLinkItems({
    docs: recent,
    query: ' Q3 Roadmap ',
    currentDocumentId: 'doc-self',
    canCreateSubpage: true,
  });
  assert.deepEqual(
    searchItems.map((i) => (i.kind === 'doc' ? `doc:${i.id}` : `create:${i.title}`)),
    ['doc:doc-1', 'doc:doc-2', 'create:Q3 Roadmap'],
  );

  const readOnlyItems = buildWikiLinkItems({
    docs: recent,
    query: 'Q3 Roadmap',
    currentDocumentId: 'doc-self',
    canCreateSubpage: false,
  });
  assert.equal(readOnlyItems.some((i) => i.kind === 'create'), false);

  const internalContent = wikiLinkContent('Architecture', '/d/doc-1');
  assert.equal(internalContent.length, 2);
  assert.equal(internalContent[0]?.marks?.[0]?.attrs?.href, '/d/doc-1');
  assert.equal(internalContent[0]?.marks?.[0]?.attrs?.target, null);

  const externalContent = wikiLinkContent('Docs', 'https://example.com');
  assert.equal(externalContent[0]?.marks?.[0]?.attrs?.target, '_blank');
});

test('normalizeLinkHref accepts safe internal and external URLs and rejects unsafe schemes', () => {
  assert.deepEqual(normalizeLinkHref(''), { ok: true, href: null, internal: false });
  assert.deepEqual(normalizeLinkHref('/d/doc-42'), { ok: true, href: '/d/doc-42', internal: true });
  assert.deepEqual(normalizeLinkHref('https://deft.dev/docs'), { ok: true, href: 'https://deft.dev/docs', internal: false });
  assert.deepEqual(normalizeLinkHref('example.com/guide'), { ok: true, href: 'https://example.com/guide', internal: false });
  assert.deepEqual(normalizeLinkHref('mailto:team@deft.dev'), { ok: true, href: 'mailto:team@deft.dev', internal: false });

  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'vbscript:msgbox(1)', '//evil.example/d/1', 'file:///etc/passwd', '/d/bad space']) {
    const res = normalizeLinkHref(bad);
    assert.equal(res.ok, false, `must reject ${bad}`);
  }

  assert.equal(parseInternalDocumentHref('/d/abc-1?comment=9'), '/d/abc-1?comment=9');
  assert.equal(parseInternalDocumentHref('/d/abc-1/extra'), null);
  assert.equal(parseInternalDocumentHref('https://deft.dev/d/abc-1'), null);
});

test('heading shortcuts use Cmd+Opt+1/2/3 on macOS and Ctrl+Shift+1/2/3 on Windows/Linux', () => {
  assert.equal(isMacPlatform({ platform: 'MacIntel' }), true);
  assert.equal(isMacPlatform({ platform: 'Win32' }), false);
  assert.equal(isMacPlatform({ platform: 'Linux x86_64' }), false);

  // macOS Option+1 produces '¡' as event.key, Digit1 as event.code.
  assert.equal(
    headingLevelForKeyEvent({ key: '¡', code: 'Digit1', metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true),
    1,
  );
  assert.equal(
    headingLevelForKeyEvent({ key: '™', code: 'Digit2', metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true),
    2,
  );
  assert.equal(
    headingLevelForKeyEvent({ key: '£', code: 'Digit3', metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true),
    3,
  );
  // macOS Cmd+Shift+3 is OS screenshot — must NOT trigger heading.
  assert.equal(
    headingLevelForKeyEvent({ key: '#', code: 'Digit3', metaKey: true, altKey: false, ctrlKey: false, shiftKey: true }, true),
    null,
  );

  // Windows/Linux Ctrl+Shift+1/2/3 produces '!', '@', '#' as event.key.
  assert.equal(
    headingLevelForKeyEvent({ key: '!', code: 'Digit1', metaKey: false, altKey: false, ctrlKey: true, shiftKey: true }, false),
    1,
  );
  assert.equal(
    headingLevelForKeyEvent({ key: '@', code: 'Digit2', metaKey: false, altKey: false, ctrlKey: true, shiftKey: true }, false),
    2,
  );
  assert.equal(
    headingLevelForKeyEvent({ key: '#', code: 'Digit3', metaKey: false, altKey: false, ctrlKey: true, shiftKey: true }, false),
    3,
  );
  // Windows/Linux Ctrl+Alt+1 (AltGr) must NOT trigger heading.
  assert.equal(
    headingLevelForKeyEvent({ key: '1', code: 'Digit1', metaKey: false, altKey: true, ctrlKey: true, shiftKey: false }, false),
    null,
  );
  // IME composition never triggers heading.
  assert.equal(
    headingLevelForKeyEvent({ key: '1', code: 'Digit1', metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, isComposing: true }, true),
    null,
  );
});

test('global shortcuts cleanly separate Cmd/Ctrl+P Quick Find, Cmd/Ctrl+Shift+P Print, Cmd/Ctrl+K, sidebar, history, and Shift+?', () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false };

  // Quick Find: Cmd/Ctrl+K and Cmd/Ctrl+P (not Shift+P)
  assert.equal(isQuickFindShortcut({ ...base, metaKey: true, key: 'k' }), true);
  assert.equal(isQuickFindShortcut({ ...base, ctrlKey: true, key: 'P' }), true);
  assert.equal(isQuickFindShortcut({ ...base, metaKey: true, shiftKey: true, key: 'P' }), false);
  assert.equal(isSelectionLinkShortcut({ ...base, metaKey: true, key: 'k' }), true);
  assert.equal(isSelectionLinkShortcut({ ...base, metaKey: true, shiftKey: true, key: 'k' }), false);

  // Print: Cmd/Ctrl+Shift+P only
  assert.equal(isPrintShortcut({ ...base, metaKey: true, shiftKey: true, key: 'P' }), true);
  assert.equal(isPrintShortcut({ ...base, ctrlKey: true, shiftKey: true, key: 'p' }), true);
  assert.equal(isPrintShortcut({ ...base, metaKey: true, key: 'p' }), false);

  // Sidebar: Cmd/Ctrl+\
  assert.equal(isToggleSidebarShortcut({ ...base, metaKey: true, key: '\\' }), true);
  assert.equal(isToggleSidebarShortcut({ ...base, ctrlKey: true, key: '\\' }), true);
  assert.equal(isToggleSidebarShortcut({ ...base, metaKey: true, shiftKey: true, key: '\\' }), false);

  // History back/forward: Cmd/Ctrl+[ and ]
  assert.equal(isDocHistoryBackShortcut({ ...base, metaKey: true, key: '[' }), true);
  assert.equal(isDocHistoryForwardShortcut({ ...base, ctrlKey: true, key: ']' }), true);
  assert.equal(isDocHistoryBackShortcut({ ...base, metaKey: true, shiftKey: true, key: '[' }), false);

  // Shortcuts help: Shift+? without modifiers
  assert.equal(isShortcutsHelpShortcut({ ...base, shiftKey: true, key: '?' }), true);
  assert.equal(isShortcutsHelpShortcut({ ...base, metaKey: true, shiftKey: true, key: '?' }), false);

  // Editable target & browser-owned form field checks
  assert.equal(isNativeFormFieldTarget({ tagName: 'INPUT' } as unknown as EventTarget), true);
  assert.equal(isNativeFormFieldTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget), true);
  assert.equal(isNativeFormFieldTarget({ tagName: 'SELECT' } as unknown as EventTarget), true);
  assert.equal(isNativeFormFieldTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget), false);
  assert.equal(isEditableEventTarget({ tagName: 'INPUT' } as unknown as EventTarget), true);
  assert.equal(isEditableEventTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget), true);
  assert.equal(isEditableEventTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget), true);
  assert.equal(isEditableEventTarget({ tagName: 'BUTTON', isContentEditable: false } as unknown as EventTarget), false);
});

test('stripInheritedHeadingShortcuts removes StarterKit Mod-Alt-1/2/3 while preserving heading levels and undoRedo config', () => {
  const patched = stripInheritedHeadingShortcuts(StarterKit.configure({ heading: { levels: [1, 2, 3] }, undoRedo: false }));
  const flat = resolveExtensions([patched]);
  const heading = flat.find((ext) => ext.name === 'heading') as unknown as {
    options: { levels: number[] };
    config: { addKeyboardShortcuts?: () => Record<string, unknown> };
  } | undefined;
  assert.ok(heading, 'heading node must remain registered');
  assert.deepEqual(heading.options.levels, [1, 2, 3]);
  assert.deepEqual(heading.config.addKeyboardShortcuts?.(), {});
  assert.equal(flat.some((ext) => ext.name === 'undoRedo'), false);
});

test('DocumentHistoryStack navigates back/forward across visited documents and resets on session switch', () => {
  assert.equal(normalizeDocumentPath('/d/doc-1?review=abc'), '/d/doc-1');
  assert.equal(normalizeDocumentPath('/chat?space=1'), null);

  const stack = new DocumentHistoryStack(4);
  stack.visit('/chat');
  assert.equal(stack.current(), null);

  stack.visit('/d/a');
  stack.visit('/d/a?comment=1'); // same doc -> no duplicate
  stack.visit('/d/b');
  stack.visit('/d/c');
  assert.equal(stack.current(), '/d/c');
  assert.equal(stack.canBack(), true);
  assert.equal(stack.canForward(), false);

  // Back to b; simulate Next.js pathname effect firing visit('/d/b')
  assert.equal(stack.back(), '/d/b');
  stack.visit('/d/b');
  assert.equal(stack.canForward(), true);
  assert.equal(stack.back(), '/d/a');
  stack.visit('/d/a');
  assert.equal(stack.back(), null);

  // Forward back to b
  assert.equal(stack.forward(), '/d/b');
  stack.visit('/d/b');
  assert.equal(stack.current(), '/d/b');

  // Visiting a new doc truncates forward stack ('/d/c')
  stack.visit('/d/d');
  assert.equal(stack.canForward(), false);
  assert.equal(stack.back(), '/d/b');
  stack.visit('/d/b');

  // Bounded cap
  stack.visit('/d/e');
  stack.visit('/d/f');
  stack.visit('/d/g');
  assert.equal(stack.current(), '/d/g');

  // Reset drops prior user's visited docs
  stack.reset();
  assert.equal(stack.current(), null);
  assert.equal(stack.canBack(), false);
});

test('MentionedInPill hides at 0 and renders singular/plural print-hidden pill for backlinks', () => {
  assert.equal(mentionedInLabel(1), 'Mentioned in 1 place');
  assert.equal(mentionedInLabel(4), 'Mentioned in 4 places');

  const empty = renderToStaticMarkup(createElement(MentionedInPill, { count: 0, active: false, onClick: () => {} }));
  assert.equal(empty, '');

  const single = renderToStaticMarkup(createElement(MentionedInPill, { count: 1, active: false, onClick: () => {} }));
  assert.match(single, /Mentioned in 1 place/);
  assert.match(single, /data-print-hide=""/);
  assert.match(single, /aria-pressed="false"/);

  const multi = renderToStaticMarkup(createElement(MentionedInPill, { count: 3, active: true, onClick: () => {} }));
  assert.match(multi, /Mentioned in 3 places/);
  assert.match(multi, /aria-pressed="true"/);
});

test('the print shortcut only claims keys on a printable document, excluding sheets on the same route', () => {
  const layout = readFileSync(path.resolve(process.cwd(), 'src/app/(app)/layout.tsx'), 'utf8');
  const page = readFileSync(path.resolve(process.cwd(), 'src/components/documents/document-page.tsx'), 'utf8');
  const branch = layout.match(/if \(!isNativeFormFieldTarget\(e.target\) && isPrintShortcut\(e\)\) \{[\s\S]*?\n      \}/)?.[0] ?? '';
  assert.match(branch, /if \(!document\.querySelector\('\[data-print-main\]'\)\) return;\s*e\.preventDefault\(\);\s*void printCurrentDocument\(\);/);
  assert.doesNotMatch(layout, /window\.print\(/);
  assert.match(page, /isSpreadsheet \? \(\s*<main className=[\s\S]*?<\/main>\s*\) : \(\s*<main data-print-main=/);
});

test('KeyboardShortcutList renders platform-aware Documents and Global shortcuts', () => {
  const printGroups = shortcutGroupsForPlatform(true).filter(group =>
    group.shortcuts.some(shortcut => shortcut.description === 'Print / Save as PDF'));
  assert.deepEqual(printGroups.map(group => group.title), ['Documents']);
  const macHtml = renderToStaticMarkup(createElement(KeyboardShortcutList, { mac: true }));
  assert.match(macHtml, /Command palette/);
  assert.match(macHtml, /Print \/ Save as PDF/);
  assert.match(macHtml, /Toggle sidebar/);
  assert.match(macHtml, /Link document or create sub-page/);
  assert.match(macHtml, /\[\[/);
  assert.match(macHtml, /⌥/);

  const winHtml = renderToStaticMarkup(createElement(KeyboardShortcutList, { mac: false }));
  assert.match(winHtml, /Ctrl/);
  assert.match(winHtml, /Shift/);
  assert.doesNotMatch(winHtml, /⌥/);
});

test('WikiLinkPopup and TipTap 3.32 lifecycle keep Searching… + Create sub-page while props.loading is true', () => {
  // TipTap 3.32 calls onStart and pre-fetch onUpdate with props.loading === true
  // BEFORE items() begins (so request counters are still equal).
  const preFetchStart = resolveWikiLinkPopupState({
    suggestionLoading: true,
    hintLoading: false,
    hasPendingRequest: false,
    query: 'R',
    items: [],
    currentDocumentId: 'doc-cur',
    canCreateSubpage: true,
  });
  assert.equal(preFetchStart.loading, true);
  assert.deepEqual(preFetchStart.items, [{ kind: 'create', title: 'R' }]);

  const pendingHtml = renderToStaticMarkup(createElement(WikiLinkPopup, {
    items: preFetchStart.items,
    query: 'R',
    loading: preFetchStart.loading,
    command: () => {},
  }));
  assert.match(pendingHtml, /Searching…/);
  assert.doesNotMatch(pendingHtml, /No matching documents/);
  assert.match(pendingHtml, /Create sub-page “R”/);

  // Out-of-order response: suggestionLoading false but newer request still in flight.
  const outOfOrder = resolveWikiLinkPopupState({
    suggestionLoading: false,
    hintLoading: false,
    hasPendingRequest: true,
    query: 'Release Subpage',
    items: [],
    currentDocumentId: 'doc-cur',
    canCreateSubpage: true,
  });
  assert.equal(outOfOrder.loading, true);
  assert.deepEqual(outOfOrder.items, [{ kind: 'create', title: 'Release Subpage' }]);

  // Settled empty response shows both "No matching documents" and Create sub-page.
  const settledEmpty = resolveWikiLinkPopupState({
    suggestionLoading: false,
    hintLoading: false,
    hasPendingRequest: false,
    query: 'Release Subpage',
    items: [{ kind: 'create', title: 'Release Subpage' }],
    currentDocumentId: 'doc-cur',
    canCreateSubpage: true,
  });
  assert.equal(settledEmpty.loading, false);
  const settledEmptyHtml = renderToStaticMarkup(createElement(WikiLinkPopup, {
    items: settledEmpty.items,
    query: 'Release Subpage',
    loading: settledEmpty.loading,
    command: () => {},
  }));
  assert.doesNotMatch(settledEmptyHtml, /Searching…/);
  assert.match(settledEmptyHtml, /No matching documents/);
  assert.match(settledEmptyHtml, /Create sub-page “Release Subpage”/);
});

test('document editor CSS styles all internal and external link marks with primary colour and underline', () => {
  const css = readFileSync(path.resolve(process.cwd(), 'src/app/globals.css'), 'utf8');
  assert.match(css, /\.deft-document-editor a\[href\]\s*\{[^}]*color:\s*var\(--primary\)[^}]*text-decoration:\s*underline/s);
});

test('the app shortcuts work on a chosen sheet cell, which can take text, and not in the editor open in one', () => {
  const cell = { tagName: 'DIV', isContentEditable: true, getAttribute: (name: string) => (name === 'role' ? 'gridcell' : null), closest: () => null };
  assert.equal(isEditableEventTarget(cell as unknown as EventTarget), false);
  assert.equal(isEditableEventTarget({ ...cell, tagName: 'INPUT' } as unknown as EventTarget), true);
  assert.equal(isEditableEventTarget({ ...cell, getAttribute: () => null } as unknown as EventTarget), true);
});
