import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';

// The colours of code blocks: lowlight's `common` bundle, ~35 languages. Large, so code-block.ts imports it on demand.
const lowlight = createLowlight(common);

const SYNC_HIGHLIGHT_MAX_LINES = 200;
const SYNC_HIGHLIGHT_MAX_CHARS = 12_000;
const MAX_HIGHLIGHT_LINES = 2_000;
const MAX_HIGHLIGHT_CHARS = 100_000;
const AUTO_DETECT_SAMPLE_CHARS = 4_000;
const DEFERRED_HIGHLIGHT_MS = 250;

const PLAIN_LANGUAGES = new Set(['plaintext', 'text', 'plain']);
const PENDING = Symbol('codeColouringPending');
const EMPTY_SPANS: readonly Span[] = [];

type SizeTier = 'sync' | 'deferred' | 'capped';
type Span = { from: number; to: number; className: string };
type CodeBlockEntry = { node: PmNode; pos: number };
type HighlightNode = { value?: string; properties?: { className?: unknown }; children?: readonly HighlightNode[] };
type PendingDecorationSet = DecorationSet & { readonly [PENDING]?: true };

const isPending = (set: DecorationSet | undefined): boolean => Boolean(set && (set as PendingDecorationSet)[PENDING]);
const unwrapPending = (set: DecorationSet): DecorationSet => (isPending(set) ? (Object.getPrototypeOf(set) as DecorationSet) : set);
const isSameBlock = (a: PmNode, b: PmNode): boolean => a === b || a.eq(b);

function withPending(set: DecorationSet, pending: boolean): DecorationSet {
  if (!pending) return set;
  const tagged = Object.create(set) as PendingDecorationSet;
  Object.defineProperty(tagged, PENDING, { value: true });
  return tagged;
}

function normalizeLanguage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const token = raw.trim().split(/\s+/)[0];
  return token ? token.toLowerCase() : '';
}

function classifyBlockSize(text: string): SizeTier {
  if (text.length > MAX_HIGHLIGHT_CHARS) return 'capped';
  let lines = 1;
  let index = text.indexOf('\n');
  while (index !== -1) {
    lines += 1;
    if (lines > MAX_HIGHLIGHT_LINES) return 'capped';
    index = text.indexOf('\n', index + 1);
  }
  return lines <= SYNC_HIGHLIGHT_MAX_LINES && text.length <= SYNC_HIGHLIGHT_MAX_CHARS ? 'sync' : 'deferred';
}

function collectSpans(
  nodes: readonly HighlightNode[] | undefined,
  parentClasses: readonly string[],
  cursor: { offset: number },
  spans: Span[],
): void {
  if (!nodes) return;
  for (const node of nodes) {
    const rawClasses = node.properties?.className;
    const ownClasses = Array.isArray(rawClasses)
      ? rawClasses.filter((item): item is string => typeof item === 'string')
      : [];
    const classes = ownClasses.length > 0 ? [...parentClasses, ...ownClasses] : parentClasses;
    if (node.children) {
      collectSpans(node.children, classes, cursor, spans);
      continue;
    }
    if (typeof node.value === 'string' && node.value.length > 0) {
      const from = cursor.offset;
      cursor.offset += node.value.length;
      if (classes.length > 0) spans.push({ from, to: cursor.offset, className: classes.join(' ') });
    }
  }
}

function highlightText(text: string, language: string): readonly Span[] {
  if (text.length === 0 || PLAIN_LANGUAGES.has(language)) return EMPTY_SPANS;
  try {
    let root: { children?: readonly HighlightNode[] };
    if (language && lowlight.registered(language)) {
      root = lowlight.highlight(language, text) as { children?: readonly HighlightNode[] };
    } else if (text.length > AUTO_DETECT_SAMPLE_CHARS) {
      const detected = lowlight.highlightAuto(text.slice(0, AUTO_DETECT_SAMPLE_CHARS)).data?.language;
      if (typeof detected !== 'string' || !lowlight.registered(detected)) return EMPTY_SPANS;
      root = lowlight.highlight(detected, text) as { children?: readonly HighlightNode[] };
    } else {
      root = lowlight.highlightAuto(text) as { children?: readonly HighlightNode[] };
    }
    const spans: Span[] = [];
    collectSpans(root.children, [], { offset: 0 }, spans);
    return spans;
  } catch {
    return EMPTY_SPANS;
  }
}

function findCodeBlocks(doc: PmNode, name: string): CodeBlockEntry[] {
  const blocks: CodeBlockEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === name) {
      blocks.push({ node, pos });
      return false;
    }
    return !node.isTextblock;
  });
  return blocks;
}

function removeInRange(
  set: DecorationSet,
  from: number,
  to: number,
  protectedRanges?: readonly { from: number; to: number }[],
): DecorationSet {
  if (from > to) return set;
  const found = set.find(from, to);
  if (found.length === 0) return set;
  if (!protectedRanges || protectedRanges.length === 0) return set.remove(found);
  const removable = found.filter(
    (deco) => !protectedRanges.some((range) => deco.from >= range.from && deco.to <= range.to),
  );
  return removable.length > 0 ? set.remove(removable) : set;
}

/** Incremental, deferred, and size-capped syntax colouring plugin for code blocks named `name`. */
export function codeColouring(name: string, defaultLanguage: string | null | undefined): Plugin {
  const pluginKey = new PluginKey<DecorationSet>('lowlight');
  const fallbackLanguage = normalizeLanguage(defaultLanguage);
  const spanCache = new WeakMap<PmNode, readonly Span[]>();

  const appendBlockDecorations = (target: Decoration[], block: CodeBlockEntry): void => {
    let spans = spanCache.get(block.node);
    if (spans === undefined) {
      const effectiveLang = normalizeLanguage(block.node.attrs.language) || fallbackLanguage;
      spans = highlightText(block.node.textContent, effectiveLang);
      spanCache.set(block.node, spans);
    }
    const contentStart = block.pos + 1;
    const maxEnd = contentStart + block.node.content.size;
    for (const span of spans) {
      const from = contentStart + span.from;
      const to = contentStart + span.to;
      if (from < to && to <= maxEnd) target.push(Decoration.inline(from, to, { class: span.className }));
    }
  };

  const highlightBlocks = (doc: PmNode, baseSet: DecorationSet, onlyUncached: boolean): DecorationSet => {
    const blocks = findCodeBlocks(doc, name);
    if (blocks.length === 0) return DecorationSet.empty;
    let nextSet = unwrapPending(baseSet);
    const toAdd: Decoration[] = [];
    for (const block of blocks) {
      if (onlyUncached && spanCache.has(block.node)) continue;
      if (onlyUncached) nextSet = removeInRange(nextSet, block.pos + 1, block.pos + block.node.nodeSize - 1);
      if (classifyBlockSize(block.node.textContent) === 'capped') {
        spanCache.set(block.node, EMPTY_SPANS);
        continue;
      }
      appendBlockDecorations(toAdd, block);
    }
    return toAdd.length > 0 ? nextSet.add(doc, toAdd) : nextSet;
  };

  const applyDocChange = (
    tr: Transaction,
    prevSet: DecorationSet,
    oldDoc: PmNode,
    newDoc: PmNode,
    isFlush: boolean,
  ): DecorationSet => {
    const oldBlocks = findCodeBlocks(oldDoc, name);
    const newBlocks = findCodeBlocks(newDoc, name);
    if (oldBlocks.length === 0 && newBlocks.length === 0) return DecorationSet.empty;

    const hadPending = isPending(prevSet);
    let nextSet = unwrapPending(prevSet).map(tr.mapping, newDoc);
    const newByPos = new Map(newBlocks.map((block) => [block.pos, block]));
    const matchedOld = new Map<number, CodeBlockEntry>();
    const unmatchedOld: CodeBlockEntry[] = [];

    for (const oldBlock of oldBlocks) {
      const mapped = tr.mapping.mapResult(oldBlock.pos, 1);
      const candidate = !mapped.deleted ? newByPos.get(mapped.pos) : undefined;
      const oldId = typeof oldBlock.node.attrs.id === 'string' ? oldBlock.node.attrs.id : null;
      const newId = candidate && typeof candidate.node.attrs.id === 'string' ? candidate.node.attrs.id : null;
      if (candidate && !matchedOld.has(candidate.pos) && oldId === newId) {
        matchedOld.set(candidate.pos, oldBlock);
      } else {
        unmatchedOld.push(oldBlock);
      }
    }

    const protectedRanges: { from: number; to: number }[] = [];
    for (const block of newBlocks) {
      const oldBlock = matchedOld.get(block.pos);
      if (oldBlock && isSameBlock(oldBlock.node, block.node)) {
        protectedRanges.push({ from: block.pos + 1, to: block.pos + block.node.nodeSize - 1 });
      }
    }

    for (const oldBlock of unmatchedOld) {
      if (oldBlock.node.content.size === 0) continue;
      nextSet = removeInRange(
        nextSet,
        tr.mapping.map(oldBlock.pos + 1, -1),
        tr.mapping.map(oldBlock.pos + oldBlock.node.nodeSize - 1, 1),
        protectedRanges,
      );
    }

    const toAdd: Decoration[] = [];
    let nextPending = false;

    for (const block of newBlocks) {
      const oldBlock = matchedOld.get(block.pos);
      const blockStart = block.pos + 1;
      const blockEnd = block.pos + block.node.nodeSize - 1;

      if (oldBlock && isSameBlock(oldBlock.node, block.node)) {
        if ((isFlush || hadPending) && !spanCache.has(block.node)) {
          const tier = classifyBlockSize(block.node.textContent);
          if (tier === 'capped') {
            spanCache.set(block.node, EMPTY_SPANS);
            nextSet = removeInRange(nextSet, blockStart, blockEnd);
          } else if (isFlush) {
            nextSet = removeInRange(nextSet, blockStart, blockEnd);
            appendBlockDecorations(toAdd, block);
          } else if (tier === 'deferred') {
            nextPending = true;
          }
        }
        continue;
      }

      if (oldBlock) {
        const mappedFrom = tr.mapping.map(oldBlock.pos + 1, -1);
        const mappedTo = tr.mapping.map(oldBlock.pos + oldBlock.node.nodeSize - 1, 1);
        if (mappedFrom < blockStart) nextSet = removeInRange(nextSet, mappedFrom, blockStart - 1, protectedRanges);
        if (mappedTo > blockEnd) nextSet = removeInRange(nextSet, blockEnd + 1, mappedTo, protectedRanges);
      }

      nextSet = removeInRange(nextSet, blockStart, blockEnd);
      const tier = classifyBlockSize(block.node.textContent);
      if (tier === 'capped') {
        spanCache.set(block.node, EMPTY_SPANS);
        continue;
      }

      const languageChanged = oldBlock
        ? normalizeLanguage(oldBlock.node.attrs.language) !== normalizeLanguage(block.node.attrs.language)
        : false;
      const highlightNow =
        tier === 'sync'
        || isFlush
        || !oldBlock
        || oldBlock.node.content.size === 0
        || languageChanged
        || spanCache.has(block.node);

      if (highlightNow) {
        appendBlockDecorations(toAdd, block);
      } else {
        // Variant 2B: clear only this actively-typed deferred block until the idle flush so Chrome doesn't relayout thousands of spans per keystroke.
        nextPending = true;
      }
    }

    return withPending(toAdd.length > 0 ? nextSet.add(newDoc, toAdd) : nextSet, nextPending);
  };

  return new Plugin<DecorationSet>({
    key: pluginKey,
    state: {
      init: (_, state) => highlightBlocks(state.doc, DecorationSet.empty, false),
      apply: (tr, prevSet, oldState, newState) => {
        const isFlush = tr.getMeta(pluginKey) === true;
        if (!tr.docChanged && !isFlush) return prevSet;
        if (!tr.docChanged && isFlush) return highlightBlocks(newState.doc, prevSet, true);
        return applyDocChange(tr, prevSet, oldState.doc, newState.doc, isFlush);
      },
    },
    props: {
      decorations: (state: EditorState) => pluginKey.getState(state),
    },
    view(view) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const schedule = () => {
        clearTimer();
        timer = setTimeout(() => {
          timer = null;
          if (view.isDestroyed || !isPending(pluginKey.getState(view.state))) return;
          view.dispatch(view.state.tr.setMeta(pluginKey, true).setMeta('addToHistory', false));
        }, DEFERRED_HIGHLIGHT_MS);
      };
      if (isPending(pluginKey.getState(view.state))) schedule();
      return {
        update(currentView, prevState) {
          if (!isPending(pluginKey.getState(currentView.state))) {
            clearTimer();
            return;
          }
          if (timer === null || currentView.state.doc !== prevState.doc) schedule();
        },
        destroy: clearTimer,
      };
    },
  });
}
