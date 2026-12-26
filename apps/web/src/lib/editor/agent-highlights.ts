// Agent-edit highlights in the document editor (spec 5.7: "the text stays
// highlighted for a while"; plan Task M9, carry-forward 1).
//
// An agent's direct edit (M4, apps/api/src/lib/document-edit.ts) appends
// { blockIds, agentUserId, askerUserId, until } to the live document's Y map
// `deft_meta`, key `agent_highlights`: people by id only, `until` 30 minutes
// on. The editor draws each listed top-level block with a tint and, before
// the first of them, a small "{agent} · for {asker}" label (mockup 2). Names
// come from the ids through the viewer's own members list (nameFor,
// lib/collab-people.ts), "A collaborator" for anyone hidden from them: never
// from the stored entry. A highlight whose `until` has passed is no longer
// drawn; the plugin redraws when the list changes, when the next highlight
// expires, and when the names change (refreshAgentHighlights).
//
// Drawing is decorations only. The plugin reads the Y map and never writes
// it, and never changes a block, its id or its content. The tint, bar and
// label use the --agent-edit-* tokens (globals.css; DOCS-UI U5, design 3.7);
// `onChange` tells the page when the list changes, so its "Edited" line is
// read again.

import { Extension, type Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type * as Y from 'yjs';
import { ownAppName } from '@/lib/collab-people';

export const AGENT_HIGHLIGHT_MAP = 'deft_meta';
export const AGENT_HIGHLIGHT_KEY = 'agent_highlights';

export type AgentHighlight = { blockIds: string[]; agentUserId: string; askerUserId: string; until: string; appName?: string };

/** The name a viewer may see for a user id. */
export type HighlightNameFor = (userId: unknown) => string;

function isHighlight(value: unknown): value is AgentHighlight {
  const h = value as AgentHighlight | null;
  return typeof h === 'object' && h !== null && Array.isArray(h.blockIds) && h.blockIds.every((id) => typeof id === 'string')
    && typeof h.agentUserId === 'string' && typeof h.askerUserId === 'string' && typeof h.until === 'string';
}

/** The stored highlights still in time at `now`; anything malformed is ignored. */
export function activeHighlights(stored: unknown, now: number): AgentHighlight[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter(isHighlight).filter((h) => {
    const until = Date.parse(h.until);
    return Number.isFinite(until) && until > now;
  });
}

/** When the next of these highlights expires (ms since the epoch), or null. */
export function nextHighlightExpiry(highlights: readonly AgentHighlight[]): number | null {
  let next: number | null = null;
  for (const h of highlights) {
    const until = Date.parse(h.until);
    if (Number.isFinite(until) && (next === null || until < next)) next = until;
  }
  return next;
}

/**
 * "Defty · for Sam": the agent and the person who asked, each named for this viewer from their id. A person's own app
 * edits as that person, so the same id twice reads "Claude (AI app) · for Sam". With more than one
 * edit labelled on the same block (polish2 D2), the count follows: "Scribe · for Olive Owner · 3 edits".
 */
export function highlightLabel(h: Pick<AgentHighlight, 'agentUserId' | 'askerUserId' | 'appName'>, nameFor: HighlightNameFor, edits = 1): string {
  const maker = h.agentUserId === h.askerUserId ? ownAppName(h.appName) : nameFor(h.agentUserId);
  const label = `${maker} · for ${nameFor(h.askerUserId)}`;
  return edits > 1 ? `${label} · ${edits} edits` : label;
}

/** A highlighted block's place in its run (fix round 2): alone, or the first, a middle or the last of two or more. */
export type RunPlace = 'single' | 'start' | 'middle' | 'end';

export type HighlightPlan = {
  /**
   * Each highlighted top-level block, once, in document order, with its place in its label's run (fix round 2, review
   * I1): drawn as data-agent-run, so a run's tint and bar join up (globals.css) and the next run stands apart.
   */
  blocks: Array<{ blockId: string; from: number; to: number; run: RunPlace }>;
  /**
   * The labels, in document order (polish2 D2, fix round 1 I1). Every affected block is worked out on its own: each
   * edit counts once on every block it lists, and the block's latest edit (the latest `until`, then the later entry)
   * names the label, with the others folded into its count. Consecutive blocks whose latest edit and count are the
   * same share one label, at the first of them (`blockIds`), so a lone edit over several blocks reads once. The
   * per-edit detail is in History.
   */
  labels: Array<{ pos: number; text: string; blockIds: string[]; extent?: string }>;
};

/** What a run of two or more blocks covers, for assistive tech: "applies to 2 paragraphs below" ("blocks" when mixed). */
export function runExtent(types: readonly string[]): string | undefined {
  if (types.length < 2) return undefined;
  return `applies to ${types.length} ${types.every((type) => type === 'paragraph') ? 'paragraphs' : 'blocks'} below`;
}

/** What to draw for `highlights` in `doc`: top-level blocks by their `id` attribute. */
export function highlightPlan(doc: ProseMirrorNode, highlights: readonly AgentHighlight[], nameFor: HighlightNameFor): HighlightPlan {
  const plan: HighlightPlan = { blocks: [], labels: [] };
  if (highlights.length === 0) return plan;
  const positions = new Map<string, { from: number; to: number }>();
  doc.forEach((node, offset) => {
    const id = node.attrs?.id;
    if (typeof id === 'string' && id && !positions.has(id)) positions.set(id, { from: offset, to: offset + node.nodeSize });
  });
  /** Per block: its latest edit (and that edit's place in the list) and how many edits touched it. */
  const perBlock = new Map<string, { latest: AgentHighlight; entry: number; until: number; edits: number }>();
  highlights.forEach((h, entry) => {
    const parsed = Date.parse(h.until);
    const until = Number.isFinite(parsed) ? parsed : -Infinity;
    // A block listed twice in one edit counts once.
    for (const id of new Set(h.blockIds)) {
      if (!positions.has(id)) continue;
      const seen = perBlock.get(id);
      if (!seen) perBlock.set(id, { latest: h, entry, until, edits: 1 });
      else perBlock.set(id, until >= seen.until ? { latest: h, entry, until, edits: seen.edits + 1 } : { ...seen, edits: seen.edits + 1 });
    }
  });
  plan.blocks = [...perBlock.keys()].map((blockId) => ({ blockId, ...positions.get(blockId)!, run: 'single' as RunPlace })).sort((a, b) => a.from - b.from);
  let run: { key: string; to: number; label: HighlightPlan['labels'][number] } | null = null;
  for (const block of plan.blocks) {
    const { latest, entry, edits } = perBlock.get(block.blockId)!;
    const key = `${entry}:${edits}`;
    if (run && run.key === key && run.to === block.from) {
      run.label.blockIds.push(block.blockId);
      run.to = block.to;
      continue;
    }
    run = { key, to: block.to, label: { pos: block.from, text: highlightLabel(latest, nameFor, edits), blockIds: [block.blockId] } };
    plan.labels.push(run.label);
  }
  // Each block's place in its run, and each run's extent.
  const byId = new Map(plan.blocks.map((block) => [block.blockId, block]));
  for (const label of plan.labels) {
    const ids = label.blockIds;
    ids.forEach((id, index) => {
      byId.get(id)!.run = ids.length === 1 ? 'single' : index === 0 ? 'start' : index === ids.length - 1 ? 'end' : 'middle';
    });
    const extent = runExtent(ids.map((id) => doc.nodeAt(byId.get(id)!.from)?.type.name ?? ''));
    if (extent) label.extent = extent;
  }
  return plan;
}
/**
 * The highlighted block's class (globals.css: the --agent-edit-bg tint; since 170 no bar on its edge). A class, not an
 * inline style, so a suggestion under review (.deft-sg-old, .deft-sg-removed, .deft-sg-conflict, declared after it)
 * draws over it on the same block (U5 review fix round 1).
 */
export const AGENT_EDIT_BLOCK_CLASS = 'deft-agent-edit';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A 12 px pen, drawn in the label's colour. */
function penIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attributes: Array<[string, string]> = [
    ['width', '12'], ['height', '12'], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'],
    ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true'], ['focusable', 'false'],
  ];
  for (const [name, value] of attributes) svg.setAttribute(name, value);
  for (const d of ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z']) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** The visually hidden text a screen reader hears after the label (fix round 2: a run's extent). */
const VISUALLY_HIDDEN = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;';

function labelElement(text: string, extent?: string): HTMLElement {
  const label = document.createElement('span');
  label.setAttribute('data-agent-highlight-label', '');
  label.setAttribute('contenteditable', 'false');
  label.style.cssText = 'position:relative;display:inline-flex;align-items:center;gap:5px;width:fit-content;max-width:100%;margin:0.5em 0 0.15em;'
    + 'padding:1px 6px;border-radius:6px;font-size:12px;font-weight:600;line-height:1.6;white-space:nowrap;overflow:hidden;'
    + 'user-select:none;pointer-events:none;color:var(--agent-edit-label-fg);background:var(--agent-edit-label-bg);';
  const name = document.createElement('span');
  name.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;';
  name.textContent = text;
  label.append(penIcon(), name);
  if (extent) {
    const scope = document.createElement('span');
    scope.setAttribute('data-agent-run-extent', '');
    scope.style.cssText = VISUALLY_HIDDEN;
    scope.textContent = ` · ${extent}`;
    label.append(scope);
  }
  return label;
}

function decorationsFor(doc: ProseMirrorNode, highlights: readonly AgentHighlight[], nameFor: HighlightNameFor): DecorationSet {
  const plan = highlightPlan(doc, highlights, nameFor);
  if (plan.blocks.length === 0) return DecorationSet.empty;
  return DecorationSet.create(doc, [
    ...plan.blocks.map((block) => Decoration.node(block.from, block.to, {
      class: AGENT_EDIT_BLOCK_CLASS, 'data-agent-highlight': 'true', 'data-agent-run': block.run,
    })),
    ...plan.labels.map((label, index) => Decoration.widget(label.pos, () => labelElement(label.text, label.extent), {
      side: -1, ignoreSelection: true, key: `agent-highlight:${index}:${label.text}:${label.extent ?? ''}`,
    })),
  ]);
}

export const agentHighlightsKey = new PluginKey<DecorationSet>('agentHighlights');

/** Draws the highlights again: after the viewer's names load or change. */
export function refreshAgentHighlights(editor: Editor | null): void {
  if (!editor || editor.isDestroyed) return;
  try {
    editor.view.dispatch(editor.state.tr.setMeta(agentHighlightsKey, 'refresh'));
  } catch {
    // Not mounted yet: its first render reads the highlights with the names as they are then.
  }
}

export type AgentHighlightsOptions = {
  /** The live document, whose `deft_meta` map holds the highlights; none draws nothing. */
  ydoc: Y.Doc | null;
  nameFor: HighlightNameFor;
  /** The clock (a test seam). */
  now: () => number;
  /** Called after the live document's highlight list changes (an agent edited it), so the page reads the document again. */
  onChange?: () => void;
};

export const AgentHighlights = Extension.create<AgentHighlightsOptions>({
  name: 'agentHighlights',

  addOptions() {
    return { ydoc: null, nameFor: () => 'A collaborator', now: () => Date.now() };
  },

  addProseMirrorPlugins() {
    const { ydoc, nameFor, now, onChange } = this.options;
    const read = (doc: ProseMirrorNode) => (ydoc
      ? decorationsFor(doc, activeHighlights(ydoc.getMap(AGENT_HIGHLIGHT_MAP).get(AGENT_HIGHLIGHT_KEY), now()), nameFor)
      : DecorationSet.empty);
    return [new Plugin<DecorationSet>({
      key: agentHighlightsKey,
      state: {
        init: (_config, state) => read(state.doc),
        apply: (tr, previous, _old, state) => (tr.docChanged || tr.getMeta(agentHighlightsKey) ? read(state.doc) : previous),
      },
      props: {
        decorations: (state) => agentHighlightsKey.getState(state),
      },
      view: (view) => {
        if (!ydoc) return {};
        const meta = ydoc.getMap(AGENT_HIGHLIGHT_MAP);
        let expiry: ReturnType<typeof setTimeout> | undefined;
        let pending: ReturnType<typeof setTimeout> | undefined;
        let destroyed = false;
        /** The highlight list changed since the last redraw: the page is told once it is drawn. */
        let changed = false;
        function schedule() {
          clearTimeout(expiry);
          const next = nextHighlightExpiry(activeHighlights(meta.get(AGENT_HIGHLIGHT_KEY), now()));
          if (next !== null) expiry = setTimeout(redraw, Math.min(Math.max(next - now(), 0) + 50, 2 ** 31 - 1));
        }
        // Never inside another dispatch (a Yjs update can arrive while the binding applies one).
        function redraw() {
          clearTimeout(pending);
          pending = setTimeout(() => {
            if (destroyed || view.isDestroyed) return;
            view.dispatch(view.state.tr.setMeta(agentHighlightsKey, 'refresh'));
            schedule();
            if (changed) {
              changed = false;
              onChange?.();
            }
          }, 0);
        }
        const observer = (event: Y.YMapEvent<unknown>) => {
          if (!event.keysChanged.has(AGENT_HIGHLIGHT_KEY)) return;
          changed = true;
          redraw();
        };
        meta.observe(observer);
        schedule();
        return {
          destroy: () => {
            destroyed = true;
            meta.unobserve(observer);
            clearTimeout(expiry);
            clearTimeout(pending);
          },
        };
      },
    })];
  },
});
