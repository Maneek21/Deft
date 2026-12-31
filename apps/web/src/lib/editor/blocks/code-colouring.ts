import type { Fragment, Node as PmNode } from '@tiptap/pm/model';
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
const PENDING_POSITIONS = Symbol('codeColouringPendingPositions');
const EMPTY_SPANS: readonly Span[] = [];
const EMPTY_PENDING: ReadonlySet<number> = new Set();

type SizeTier = 'sync' | 'deferred' | 'capped';
type Span = { from: number; to: number; className: string };
type CodeBlockEntry = { node: PmNode; pos: number };
type ChangedRange = { from: number; to: number };
type HighlightNode = { value?: string; properties?: { className?: unknown }; children?: readonly HighlightNode[] };
type ColouringDecorationSet = DecorationSet & { readonly [PENDING_POSITIONS]?: ReadonlySet<number> };

function getPendingPositions(set: DecorationSet | undefined): ReadonlySet<number> {
  if (!set) {
    return EMPTY_PENDING;
  }
  return (set as ColouringDecorationSet)[PENDING_POSITIONS] ?? EMPTY_PENDING;
}

function isPending(set: DecorationSet | undefined): boolean {
  return getPendingPositions(set).size > 0;
}

function unwrapState(set: DecorationSet): DecorationSet {
  const tagged = set as ColouringDecorationSet;
  if (tagged[PENDING_POSITIONS] !== undefined) {
    return Object.getPrototypeOf(set) as DecorationSet;
  }
  return set;
}

function withPendingPositions(set: DecorationSet, pendingPositions: ReadonlySet<number>): DecorationSet {
  const base = unwrapState(set);
  if (pendingPositions.size === 0) {
    return base;
  }
  const tagged = Object.create(base) as ColouringDecorationSet;
  Object.defineProperty(tagged, PENDING_POSITIONS, {
    value: pendingPositions,
  });
  return tagged;
}

function normalizeLanguage(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const token = raw.trim().split(/\s+/)[0];
  return token ? token.toLowerCase() : '';
}

function classifyBlockSize(text: string): SizeTier {
  if (text.length > MAX_HIGHLIGHT_CHARS) {
    return 'capped';
  }
  let lines = 1;
  let index = text.indexOf('\n');
  while (index !== -1) {
    lines += 1;
    if (lines > MAX_HIGHLIGHT_LINES) {
      return 'capped';
    }
    index = text.indexOf('\n', index + 1);
  }
  if (lines <= SYNC_HIGHLIGHT_MAX_LINES && text.length <= SYNC_HIGHLIGHT_MAX_CHARS) {
    return 'sync';
  }
  return 'deferred';
}

function collectSpans(
  nodes: readonly HighlightNode[] | undefined,
  parentClasses: readonly string[],
  cursor: { offset: number },
  spans: Span[],
): void {
  if (!nodes) {
    return;
  }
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
      if (classes.length > 0) {
        spans.push({ from, to: cursor.offset, className: classes.join(' ') });
      }
    }
  }
}

function highlightText(text: string, language: string): readonly Span[] {
  if (text.length === 0 || PLAIN_LANGUAGES.has(language)) {
    return EMPTY_SPANS;
  }
  try {
    let root: { children?: readonly HighlightNode[] };
    if (language && lowlight.registered(language)) {
      root = lowlight.highlight(language, text) as { children?: readonly HighlightNode[] };
    } else if (text.length > AUTO_DETECT_SAMPLE_CHARS) {
      const detected = lowlight.highlightAuto(text.slice(0, AUTO_DETECT_SAMPLE_CHARS)).data?.language;
      if (typeof detected !== 'string' || !lowlight.registered(detected)) {
        return EMPTY_SPANS;
      }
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

function collectChangedRanges(tr: Transaction): ChangedRange[] {
  const ranges: ChangedRange[] = [];
  const { maps, from: mapFrom, to: mapTo } = tr.mapping;
  for (let i = mapFrom; i < mapTo; i += 1) {
    const stepMap = maps[i];
    if (!stepMap) {
      continue;
    }
    const rest = i + 1 < mapTo ? tr.mapping.slice(i + 1, mapTo) : null;
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const mappedFrom = rest ? rest.map(newStart, -1) : newStart;
      const mappedTo = rest ? rest.map(newEnd, 1) : newEnd;
      if (mappedFrom <= mappedTo) {
        ranges.push({ from: mappedFrom, to: mappedTo });
      } else {
        ranges.push({ from: mappedTo, to: mappedFrom });
      }
    });
  }
  return ranges;
}

function contentTouchedBySteps(
  ranges: readonly ChangedRange[],
  blockStart: number,
  blockEnd: number,
): boolean {
  for (const range of ranges) {
    if (range.from === range.to) {
      if (range.from >= blockStart && range.from <= blockEnd) {
        return true;
      }
    } else if (range.from < blockEnd && range.to > blockStart) {
      return true;
    }
  }
  return false;
}

function removeInRange(
  set: DecorationSet,
  from: number,
  to: number,
  protectedRanges?: readonly { from: number; to: number }[],
): DecorationSet {
  if (from > to) {
    return set;
  }
  const found = set.find(from, to);
  if (found.length === 0) {
    return set;
  }
  if (!protectedRanges || protectedRanges.length === 0) {
    return set.remove(found);
  }
  const removable = found.filter(
    (deco) => !protectedRanges.some((range) => deco.from >= range.from && deco.to <= range.to),
  );
  return removable.length > 0 ? set.remove(removable) : set;
}

/** Incremental, deferred, and size-capped syntax colouring plugin for code blocks named `name`. */
export function codeColouring(name: string, defaultLanguage: string | null | undefined): Plugin {
  const pluginKey = new PluginKey<DecorationSet>('lowlight');
  const fallbackLanguage = normalizeLanguage(defaultLanguage);
  const spanCache = new WeakMap<Fragment, Map<string, readonly Span[]>>();

  const getCachedSpans = (content: Fragment, effectiveLang: string): readonly Span[] | undefined => {
    return spanCache.get(content)?.get(effectiveLang);
  };

  const cacheSpans = (content: Fragment, effectiveLang: string, spans: readonly Span[]): void => {
    let byLang = spanCache.get(content);
    if (!byLang) {
      byLang = new Map();
      spanCache.set(content, byLang);
    }
    byLang.set(effectiveLang, spans);
  };

  const getBlockSpans = (node: PmNode): readonly Span[] => {
    if (node.content.size === 0) {
      return EMPTY_SPANS;
    }
    const effectiveLang = normalizeLanguage(node.attrs.language) || fallbackLanguage;
    if (PLAIN_LANGUAGES.has(effectiveLang)) {
      return EMPTY_SPANS;
    }
    const cached = getCachedSpans(node.content, effectiveLang);
    if (cached !== undefined) {
      return cached;
    }
    const computed = highlightText(node.textContent, effectiveLang);
    cacheSpans(node.content, effectiveLang, computed);
    return computed;
  };

  const appendBlockDecorations = (target: Decoration[], block: CodeBlockEntry): void => {
    const spans = getBlockSpans(block.node);
    const contentStart = block.pos + 1;
    const maxEnd = contentStart + block.node.content.size;
    for (const span of spans) {
      const from = contentStart + span.from;
      const to = contentStart + span.to;
      if (from < to && to <= maxEnd) {
        target.push(Decoration.inline(from, to, { class: span.className }));
      }
    }
  };

  const highlightInitialBlocks = (doc: PmNode): DecorationSet => {
    const blocks = findCodeBlocks(doc, name);
    if (blocks.length === 0) {
      return DecorationSet.empty;
    }
    const toAdd: Decoration[] = [];
    for (const block of blocks) {
      if (block.node.content.size === 0) {
        continue;
      }
      if (classifyBlockSize(block.node.textContent) === 'capped') {
        continue;
      }
      appendBlockDecorations(toAdd, block);
    }
    return toAdd.length > 0 ? DecorationSet.create(doc, toAdd) : DecorationSet.empty;
  };

  const flushPendingBlocks = (doc: PmNode, prevSet: DecorationSet): DecorationSet => {
    const prevPending = getPendingPositions(prevSet);
    if (prevPending.size === 0) {
      return unwrapState(prevSet);
    }
    let nextSet = unwrapState(prevSet);
    const toAdd: Decoration[] = [];
    for (const pos of prevPending) {
      const node = doc.nodeAt(pos);
      if (!node || node.type.name !== name) {
        continue;
      }
      const blockStart = pos + 1;
      const blockEnd = pos + node.nodeSize - 1;
      nextSet = removeInRange(nextSet, blockStart, blockEnd);
      if (node.content.size === 0) {
        continue;
      }
      if (classifyBlockSize(node.textContent) === 'capped') {
        continue;
      }
      appendBlockDecorations(toAdd, { node, pos });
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
    if (oldBlocks.length === 0 && newBlocks.length === 0) {
      return DecorationSet.empty;
    }

    const prevPending = getPendingPositions(prevSet);
    let nextSet = unwrapState(prevSet).map(tr.mapping, newDoc);
    const changedRanges = collectChangedRanges(tr);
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

    const unchangedPositions = new Set<number>();
    const protectedRanges: { from: number; to: number }[] = [];
    for (const block of newBlocks) {
      const oldBlock = matchedOld.get(block.pos);
      if (!oldBlock) {
        continue;
      }
      const blockStart = block.pos + 1;
      const blockEnd = block.pos + block.node.nodeSize - 1;
      const sameContentIdentity = oldBlock.node.content === block.node.content;
      const contentTouched = !sameContentIdentity || contentTouchedBySteps(changedRanges, blockStart, blockEnd);
      const languageChanged =
        normalizeLanguage(oldBlock.node.attrs.language) !== normalizeLanguage(block.node.attrs.language);
      if (!contentTouched && !languageChanged) {
        unchangedPositions.add(block.pos);
        protectedRanges.push({ from: blockStart, to: blockEnd });
      }
    }

    for (const oldBlock of unmatchedOld) {
      if (oldBlock.node.content.size === 0) {
        continue;
      }
      nextSet = removeInRange(
        nextSet,
        tr.mapping.map(oldBlock.pos + 1, -1),
        tr.mapping.map(oldBlock.pos + oldBlock.node.nodeSize - 1, 1),
        protectedRanges,
      );
    }

    const toAdd: Decoration[] = [];
    const nextPending = new Set<number>();

    for (const block of newBlocks) {
      const oldBlock = matchedOld.get(block.pos);
      const blockStart = block.pos + 1;
      const blockEnd = block.pos + block.node.nodeSize - 1;
      const wasPending = oldBlock ? prevPending.has(oldBlock.pos) : false;

      if (oldBlock && unchangedPositions.has(block.pos)) {
        if (wasPending) {
          if (isFlush) {
            nextSet = removeInRange(nextSet, blockStart, blockEnd);
            if (block.node.content.size > 0 && classifyBlockSize(block.node.textContent) !== 'capped') {
              appendBlockDecorations(toAdd, block);
            }
          } else {
            nextPending.add(block.pos);
          }
        }
        continue;
      }

      if (oldBlock) {
        const mappedFrom = tr.mapping.map(oldBlock.pos + 1, -1);
        const mappedTo = tr.mapping.map(oldBlock.pos + oldBlock.node.nodeSize - 1, 1);
        if (mappedFrom < blockStart) {
          nextSet = removeInRange(nextSet, mappedFrom, blockStart - 1, protectedRanges);
        }
        if (mappedTo > blockEnd) {
          nextSet = removeInRange(nextSet, blockEnd + 1, mappedTo, protectedRanges);
        }
      }

      nextSet = removeInRange(nextSet, blockStart, blockEnd);
      if (block.node.content.size === 0) {
        continue;
      }

      const tier = classifyBlockSize(block.node.textContent);
      if (tier === 'capped') {
        continue;
      }

      const languageChanged = oldBlock
        ? normalizeLanguage(oldBlock.node.attrs.language) !== normalizeLanguage(block.node.attrs.language)
        : false;
      const restoredEqualContent = Boolean(
        oldBlock
        && !wasPending
        && !languageChanged
        && oldBlock.node.content.size === block.node.content.size
        && oldBlock.node.content.eq(block.node.content),
      );

      if (restoredEqualContent && oldBlock) {
        const effectiveLang = normalizeLanguage(block.node.attrs.language) || fallbackLanguage;
        const prevSpans = getCachedSpans(oldBlock.node.content, effectiveLang);
        if (prevSpans !== undefined) {
          cacheSpans(block.node.content, effectiveLang, prevSpans);
        }
      }

      const highlightNow =
        tier === 'sync'
        || isFlush
        || !oldBlock
        || oldBlock.node.content.size === 0
        || languageChanged
        || restoredEqualContent;

      if (highlightNow) {
        appendBlockDecorations(toAdd, block);
      } else {
        // Defer re-highlighting this actively-edited large block until typing pauses so Chrome avoids per-keystroke span relayout.
        nextPending.add(block.pos);
      }
    }

    const updatedSet = toAdd.length > 0 ? nextSet.add(newDoc, toAdd) : nextSet;
    return withPendingPositions(updatedSet, nextPending);
  };

  return new Plugin<DecorationSet>({
    key: pluginKey,
    state: {
      init: (_, state) => highlightInitialBlocks(state.doc),
      apply: (tr, prevSet, oldState, newState) => {
        const isFlush = tr.getMeta(pluginKey) === true;
        if (!tr.docChanged && !isFlush) {
          return prevSet;
        }
        if (!tr.docChanged && isFlush) {
          return flushPendingBlocks(newState.doc, prevSet);
        }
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
          if (view.isDestroyed || !isPending(pluginKey.getState(view.state))) {
            return;
          }
          view.dispatch(view.state.tr.setMeta(pluginKey, true).setMeta('addToHistory', false));
        }, DEFERRED_HIGHLIGHT_MS);
      };
      if (isPending(pluginKey.getState(view.state))) {
        schedule();
      }
      return {
        update(currentView, prevState) {
          if (!isPending(pluginKey.getState(currentView.state))) {
            clearTimer();
            return;
          }
          if (timer === null || currentView.state.doc !== prevState.doc) {
            schedule();
          }
        },
        destroy: clearTimer,
      };
    },
  });
}
