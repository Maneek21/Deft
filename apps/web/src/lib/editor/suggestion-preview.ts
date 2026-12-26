// An agent's suggested edit shown in place in the live document editor
// (DOCS-UI U5; design 3.8). While the asker reviews a suggestion, each change
// is drawn where it would land:
// - a changed block keeps its text, struck through (or not, while unticked),
//   with the proposed text in a widget right after it;
// - a removed block is struck through, with a "Removed" marker;
// - a new block (or a changed one someone has since deleted) is drawn as a
//   widget exactly where accepting the ticked changes would put it, through
//   proposalOrder (@deft/doc-schema/proposal-order, the id-level twin of the
//   server's applyProposalToJson). An unticked one is drawn, dimmed, where it
//   would go if ticked.
// Each change has a numbered marker before it, numbered in document order
// (polish2 P1, suggestionDisplayOrder); the review's block order stays the
// changes' identity (data-suggestion-index, activation, what is applied).
//
// It is decorations only (plan review P2): the plugin never writes the
// document, so it never produces a Yjs update with content, and the
// transaction that sets the preview is kept out of the undo history.
// Widgets are contenteditable=false, ignore pointer events and selection, and
// nothing is drawn while no review is open.

import { Extension, type Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { proposalOrder, type ProposalChange } from '@deft/doc-schema/proposal-order';
import { blockText, type ReviewNode } from '@/lib/suggestion-review';
import { CHANGED_SINCE, CHANGE_NEW, CHANGE_REMOVED } from '@/lib/document-copy';

/** The marker of a new block that accepting would put at the end (its proposed neighbour isn't going in, or has gone). */
export const NEW_PLACED_AT_END = `${CHANGE_NEW} · placed at the end`;

/** What a screen reader hears for each marker; `last` when the block holds several changes. */
export const suggestedChangeOf = (n: number, m: number, last = n) => (last > n ? `Suggested changes ${n} to ${last} of ${m}` : `Suggested change ${n} of ${m}`);

export type SuggestionPreviewModel = {
  /** In review order (the server's changed_block_ids order, as applyProposalToJson iterates). */
  blocks: Array<{ block_id: string; before: ReviewNode | null; after: ReviewNode | null; conflict: boolean; previous_block_id?: string | null;
    /** The review's changes in this block, when they are several: the points of a list. */
    changes?: string[] }>;
  selected: ReadonlySet<string>;
  /** The change the panel last activated (its number, 1..m): its marker pulses. */
  activeIndex?: number | null;
};

/**
 * What the preview draws. `index` is the change's number, 1..m in the review's order. Widgets are listed in the order
 * they are drawn: by position, then, at one position, the proposals that follow the block ending there (a changed
 * block's own proposal first, then new blocks in proposed order), then the marker of the block starting there.
 */
export type SuggestionPreviewPlan = {
  nodes: Array<{ from: number; to: number; index: number; kind: 'old' | 'removed'; selected: boolean; conflict: boolean }>;
  widgets: Array<{ pos: number; side: -1 | 1; index: number; kind: 'marker' | 'new'; label: string | null;
    text: string; nodeType: string | null; selected: boolean; conflict: boolean }>;
};

type Widget = SuggestionPreviewPlan['widgets'][number];

/** What to draw for `model` over `doc`: top-level blocks found by their `id` attribute, as highlightPlan does. */
export function suggestionPreviewPlan(doc: ProseMirrorNode, model: SuggestionPreviewModel | null): SuggestionPreviewPlan {
  const plan: SuggestionPreviewPlan = { nodes: [], widgets: [] };
  if (!model || model.blocks.length === 0) return plan;

  const positions = new Map<string, { from: number; to: number }>();
  const currentIds: string[] = [];
  doc.forEach((node, offset) => {
    const id = node.attrs?.id;
    if (typeof id === 'string' && id && !positions.has(id)) {
      positions.set(id, { from: offset, to: offset + node.nodeSize });
      currentIds.push(id);
    }
  });

  const changes: ProposalChange[] = model.blocks.map((block) => ({
    block_id: block.block_id, removed: block.after === null, previous_block_id: block.previous_block_id ?? null,
  }));
  const reviewIds = model.blocks.map((block) => block.block_id);
  const selectedInOrder = reviewIds.filter((id) => model.selected.has(id));

  // Where the placed blocks (new, or changed but since deleted) are drawn (review fix rounds 1 and 2): one display
  // sequence of ids, `shown`.
  // - It starts as the accept order, proposalOrder over the ticked changes, so the ticked proposals are drawn exactly
  //   in the order accepting puts them.
  // - Each unticked placed block u goes in right after the block just before it in the order accepting would give
  //   with u ticked too (or first), so it shows where it would go; it never moves a ticked one.
  // - Unticked blocks that land in the same slot keep the order of every change applied.
  // Each placed block is then drawn at the end of the nearest block before it in `shown` that is in the document.
  const accepted = proposalOrder(currentIds, changes, selectedInOrder);
  const acceptedSet = new Set(accepted);
  const everything = new Map(proposalOrder(currentIds, changes, reviewIds).map((id, at) => [id, at]));
  const START = '\u0000start';
  const slots = new Map<string, string[]>();
  const ownOrder = new Map<string, string[]>();
  for (const id of selectedInOrder) ownOrder.set(id, accepted);
  for (const block of model.blocks) {
    const id = block.block_id;
    if (block.after === null || positions.has(id) || model.selected.has(id) || ownOrder.has(id)) continue;
    const withIt = proposalOrder(currentIds, changes, reviewIds.filter((other) => other === id || model.selected.has(other)));
    ownOrder.set(id, withIt);
    let before = START;
    for (let j = withIt.indexOf(id) - 1; j >= 0; j -= 1) {
      if (acceptedSet.has(withIt[j]!)) { before = withIt[j]!; break; }
    }
    slots.set(before, [...(slots.get(before) ?? []), id]);
  }
  const bySlot = (slot: string) => (slots.get(slot) ?? [])
    .sort((p, q) => (everything.get(p) ?? Infinity) - (everything.get(q) ?? Infinity) || reviewIds.indexOf(p) - reviewIds.indexOf(q));
  const shown = [...bySlot(START), ...accepted.flatMap((id) => [id, ...bySlot(id)])];
  const shownRank = new Map(shown.map((id, at) => [id, at]));
  /** Where a placed block is drawn: the end of the nearest block before it in `shown` that is in the document, else 0. */
  const anchorPos = (id: string) => {
    for (let j = (shownRank.get(id) ?? 0) - 1; j >= 0; j -= 1) {
      const at = positions.get(shown[j]!);
      if (at) return at.to;
    }
    return 0;
  };

  // Each widget's place among those at its position: [tier, own proposal (0) or placed (1), place in `shown`,
  // marker first].
  const ranked: Array<{ widget: Widget; rank: [number, number, number, number] }> = [];
  const push = (widget: Widget, tier: number, sub: number, blockId: string) => {
    const rank = shownRank.get(blockId) ?? shown.length + widget.index;
    ranked.push({ widget, rank: [tier, sub, rank, widget.kind === 'marker' ? 0 : 1] });
  };

  model.blocks.forEach((block, i) => {
    const index = i + 1;
    const selected = model.selected.has(block.block_id);
    const conflict = block.conflict === true;
    const at = positions.get(block.block_id);
    const proposal = (pos: number, side: -1 | 1): Widget => ({
      pos, side, index, kind: 'new', label: null, text: blockText(block.after), nodeType: block.after?.type ?? null, selected, conflict,
    });
    const marker = (pos: number, label: string | null): Widget => ({
      pos, side: -1, index, kind: 'marker', label, text: '', nodeType: null, selected, conflict,
    });

    if (block.after === null) {
      // Removed: struck through in place; one already gone from the document is listed only in the panel.
      if (!at) return;
      plan.nodes.push({ ...at, index, kind: 'removed', selected, conflict });
      push(marker(at.from, CHANGE_REMOVED), 2, 0, block.block_id);
      return;
    }
    if (at) {
      // Changed: the old text in place, the proposal right after it.
      plan.nodes.push({ ...at, index, kind: 'old', selected, conflict });
      push(marker(at.from, conflict ? CHANGED_SINCE : null), 2, 0, block.block_id);
      push(proposal(at.to, 1), 1, 0, block.block_id);
      return;
    }
    // New, or changed but since deleted: where accepting the ticked changes (and this one) would put it.
    if (!shownRank.has(block.block_id)) return;
    const order = ownOrder.get(block.block_id) ?? accepted;
    const k = order.indexOf(block.block_id);
    const pos = anchorPos(block.block_id);
    const previous = block.previous_block_id ?? null;
    const atEnd = previous !== null && (k <= 0 || order[k - 1] !== previous);
    push(marker(pos, atEnd ? NEW_PLACED_AT_END : CHANGE_NEW), 1, 1, block.block_id);
    push(proposal(pos, 1), 1, 1, block.block_id);
  });

  ranked.sort((a, b) => a.widget.pos - b.widget.pos
    || a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || a.rank[3] - b.rank[3]);
  plan.widgets = ranked.map((entry) => entry.widget);
  plan.nodes.sort((a, b) => a.from - b.from);
  return plan;
}

/**
 * The changes' block ids in the order they are drawn in the document (DOCS-UI polish2 P1): the number each change shows,
 * here and in the review panel, is its place in this list. It is read as if every change were ticked, so unticking one
 * never renumbers the rest; a change with no marker (a removed block already gone from the document) goes last, in
 * review order. The review's own order stays the changes' identity: `index`, data-suggestion-index, activation and
 * what Accept sends.
 */
export function suggestionDisplayOrder(doc: ProseMirrorNode, model: SuggestionPreviewModel | null): string[] {
  if (!model || model.blocks.length === 0) return [];
  const everyChange = { blocks: model.blocks, selected: new Set(model.blocks.map((block) => block.block_id)), activeIndex: null };
  const order: string[] = [];
  for (const widget of suggestionPreviewPlan(doc, everyChange).widgets) {
    const id = widget.kind === 'marker' ? model.blocks[widget.index - 1]?.block_id : undefined;
    if (id !== undefined && !order.includes(id)) order.push(id);
  }
  for (const block of model.blocks) if (!order.includes(block.block_id)) order.push(block.block_id);
  // A list's points stand where the list does, in its own order.
  return order.flatMap((id) => model.blocks.find((block) => block.block_id === id)?.changes ?? [id]);
}

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);

/** A change's marker: its review index as data-suggestion-index, and `shown`, its number in document order, up to `last` for a list. */
function markerElement(w: Widget, total: number, pulse: boolean, shown: number, last: number): HTMLElement {
  const marker = document.createElement('span');
  marker.className = pulse ? 'deft-sg-marker deft-sg-marker--pulse' : 'deft-sg-marker';
  marker.setAttribute('data-suggestion-index', String(w.index));
  marker.setAttribute('contenteditable', 'false');
  marker.style.cssText = 'pointer-events:none;user-select:none;';
  const n = document.createElement('span');
  n.className = 'deft-sg-n';
  n.setAttribute('aria-hidden', 'true');
  n.textContent = last > shown ? `${shown}–${last}` : String(shown);
  marker.append(n);
  if (w.label) marker.append(document.createTextNode(w.label));
  const sr = document.createElement('span');
  sr.className = 'sr-only';
  sr.textContent = suggestedChangeOf(shown, total, last);
  marker.append(sr);
  return marker;
}

function proposalElement(w: Widget): HTMLElement {
  const proposal = document.createElement('div');
  proposal.className = ['deft-sg-new', w.selected ? '' : 'deft-sg-new--off', w.nodeType === 'heading' ? 'deft-sg-new--heading' : '']
    .filter(Boolean).join(' ');
  proposal.setAttribute('data-suggestion-index', String(w.index));
  proposal.setAttribute('contenteditable', 'false');
  proposal.style.cssText = 'pointer-events:none;user-select:none;';
  proposal.textContent = w.nodeType && LIST_TYPES.has(w.nodeType)
    ? w.text.split('\n').map((line) => `• ${line}`).join('\n')
    : w.text;
  return proposal;
}

function decorationsFor(doc: ProseMirrorNode, model: SuggestionPreviewModel | null): DecorationSet {
  const plan = suggestionPreviewPlan(doc, model);
  if (!model || (plan.nodes.length === 0 && plan.widgets.length === 0)) return DecorationSet.empty;
  const total = model.blocks.reduce((sum, block) => sum + (block.changes?.length ?? 1), 0);
  const active = model.activeIndex ?? null;
  // Polish2 P1: the number shown is the change's place in document order.
  const order = suggestionDisplayOrder(doc, model);
  const shownOf = (index: number) => {
    const block = model.blocks[index - 1];
    return order.indexOf(block?.changes?.[0] ?? block?.block_id ?? '') + 1 || index;
  };
  // The plan's order is the drawing order. Widgets at one position are drawn in order of their `side`, so each gets
  // its own, increasing, side there (all before the position: they are rebuilt on every change, never mapped).
  const seenAt = new Map<number, number>();
  const widgets = plan.widgets.map((w) => {
    const rank = seenAt.get(w.pos) ?? 0;
    seenAt.set(w.pos, rank + 1);
    const pulse = w.kind === 'marker' && active === w.index;
    const shown = shownOf(w.index);
    const last = shown + (model.blocks[w.index - 1]?.changes?.length ?? 1) - 1;
    const key = ['sg', w.kind, w.index, shown, last, total, w.selected ? 1 : 0, w.conflict ? 1 : 0, pulse ? 1 : 0, w.label ?? '', w.nodeType ?? '', w.text]
      .join('\u0000');
    return Decoration.widget(w.pos, () => (w.kind === 'marker' ? markerElement(w, total, pulse, shown, last) : proposalElement(w)), {
      side: -1000 + rank, ignoreSelection: true, key,
    });
  });
  const nodes = plan.nodes.map((node) => Decoration.node(node.from, node.to, {
    class: [node.kind === 'old' ? 'deft-sg-old' : 'deft-sg-removed', node.selected ? '' : 'deft-sg-old--keep', node.conflict ? 'deft-sg-conflict' : '']
      .filter(Boolean).join(' '),
    'data-suggestion-index': String(node.index),
  }));
  return DecorationSet.create(doc, [...nodes, ...widgets]);
}

type PreviewState = { model: SuggestionPreviewModel | null; decorations: DecorationSet };

export const suggestionPreviewKey = new PluginKey<PreviewState>('suggestionPreview');

/**
 * Shows `model` in the editor, or nothing for null. One transaction with only a meta: no step, so no document change
 * and no Yjs update, and kept out of the undo history.
 */
export function setSuggestionPreview(editor: Editor | null, model: SuggestionPreviewModel | null): void {
  // A destroyed editor has no schema left.
  if (!editor || !editor.schema) return;
  try {
    // Kept for the plugin's first state: TipTap adds the plugins only when the editor mounts.
    const storage = (editor.storage as unknown as Record<string, PreviewStorage | undefined>).suggestionPreview;
    const current = suggestionPreviewKey.getState(editor.state);
    // Already showing exactly this (no review stays no review): no transaction at all.
    if (current ? current.model === model : storage?.model === model) return;
    if (storage) storage.model = model;
    // Not mounted yet: the plugin starts from the stored model when it is.
    if (!current) return;
    const tr = editor.state.tr.setMeta(suggestionPreviewKey, { model }).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  } catch {
    // Destroyed meanwhile: there is nothing left to draw on.
  }
}

type PreviewStorage = { model: SuggestionPreviewModel | null };

export const SuggestionPreview = Extension.create<Record<string, never>, PreviewStorage>({
  name: 'suggestionPreview',

  addStorage() {
    return { model: null };
  },

  addProseMirrorPlugins() {
    const storage = this.storage;
    return [new Plugin<PreviewState>({
      key: suggestionPreviewKey,
      state: {
        init: (_config, state) => ({ model: storage.model, decorations: decorationsFor(state.doc, storage.model) }),
        apply: (tr, previous, _old, state) => {
          const meta = tr.getMeta(suggestionPreviewKey) as { model: SuggestionPreviewModel | null } | undefined;
          if (meta) return { model: meta.model, decorations: decorationsFor(state.doc, meta.model) };
          if (tr.docChanged && previous.model) return { model: previous.model, decorations: decorationsFor(state.doc, previous.model) };
          return previous;
        },
      },
      props: {
        decorations: (state) => suggestionPreviewKey.getState(state)?.decorations,
      },
    })];
  },
});
