import type { JSONContent } from '@tiptap/core';
import { NativeMentionKindSchema, nativeMentionPlaceholder, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';

/** A mention keeps what it names: the slide asks for the name as the page does, so only whoever may read it is told. */
export type InlineRun = { kind: 'text'; text: string } | { kind: 'code'; text: string } | { kind: 'break' } | { kind: 'mention'; of: NativeMentionKind; id: string };
export type SlideListItem = { checked?: boolean; value?: number; blocks: SlideBlock[] };
export type SlideBlock =
  | { kind: 'paragraph'; runs: InlineRun[] }
  | { kind: 'subheading'; runs: InlineRun[] }
  | { kind: 'toggle'; runs: InlineRun[] }
  | { kind: 'list'; style: 'bullet' | 'ordered' | 'task'; start?: number; items: SlideListItem[] }
  | { kind: 'quote'; blocks: SlideBlock[] }
  | { kind: 'code'; text: string }
  | { kind: 'placeholder'; label: string; note?: string };
/** `titleRuns`: the title again, where it names somebody or something. */
export type Slide = { title: string; titleRuns?: InlineRun[]; blocks: SlideBlock[] };

const MAX_DEPTH = 16;
const MAX_START = 2_147_483_647;
const EXIT_NOTE = 'Exit to view in the document.';
const LIST_STYLES = new Map<string, 'bullet' | 'ordered' | 'task'>([['bulletList', 'bullet'], ['orderedList', 'ordered'], ['taskList', 'task']]);
const MEDIA_TYPES = new Set(['video', 'audio', 'file', 'embed', 'iframe']);

const cleanTitle = (value: string | null | undefined) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '') || 'Untitled';
const isEmbedSrc = (src: unknown) => typeof src === 'string' && src.replace(/^[\s\p{Cc}]+/u, '').toLowerCase().startsWith('deft-embed:');
const hasText = (runs: readonly InlineRun[]) => runs.some((r) => r.kind === 'mention' || (r.kind !== 'break' && r.text.trim().length > 0));
const plainText = (runs: readonly InlineRun[]) => runs.map((r) => (r.kind === 'break' ? ' ' : r.kind === 'mention' ? nativeMentionPlaceholder(r.of) : r.text)).join('').replace(/\s+/g, ' ').trim();
/** What names nothing says what the page says of it. */
function mentionRun(node: JSONContent): InlineRun {
  const of = NativeMentionKindSchema.safeParse(node.attrs?.kind), id = ResourceOpaqueIdSchema.safeParse(node.attrs?.id);
  return of.success && id.success ? { kind: 'mention', of: of.data, id: id.data } : { kind: 'text', text: 'Unavailable reference' };
}
const mediaLabel = (node: JSONContent) => (node.type === 'image' ? (isEmbedSrc(node.attrs?.src) ? 'Embed' : 'Image') : node.type === 'embed' ? 'Embed' : 'Media');

function extractRuns(nodes: readonly JSONContent[] | undefined, depth: number): InlineRun[] {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return [];
  const runs: InlineRun[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'text') {
      if (typeof node.text === 'string' && node.text) {
        runs.push(Array.isArray(node.marks) && node.marks.some((m: { type?: unknown }) => m?.type === 'code') ? { kind: 'code', text: node.text } : { kind: 'text', text: node.text });
      }
    } else if (node.type === 'hardBreak') runs.push({ kind: 'break' });
    else if (node.type === 'nativeMention') runs.push(mentionRun(node));
    else if (node.type === 'mention') runs.push({ kind: 'text', text: 'Mention' });
    else if (node.type === 'tableOfContents') continue;
    else if (node.type === 'image' || (typeof node.type === 'string' && MEDIA_TYPES.has(node.type))) runs.push({ kind: 'text', text: mediaLabel(node) });
    else if (node.type === 'taskView') runs.push({ kind: 'text', text: 'Task view' });
    else if (node.type === 'table') runs.push({ kind: 'text', text: 'Table' });
    else runs.push({ kind: 'text', text: 'Item' });
  }
  return runs;
}

const extractCode = (nodes: readonly JSONContent[] | undefined) =>
  Array.isArray(nodes) ? nodes.map((n) => (n?.type === 'text' && typeof n.text === 'string' ? n.text : n?.type === 'hardBreak' ? '\n' : '')).join('') : '';

const projectChildren = (nodes: readonly JSONContent[] | undefined, depth: number): SlideBlock[] =>
  Array.isArray(nodes) && depth <= MAX_DEPTH ? nodes.flatMap((child) => projectBlock(child, depth)) : [];

function projectList(node: JSONContent, style: 'bullet' | 'ordered' | 'task', depth: number): SlideBlock[] {
  if (!Array.isArray(node.content) || depth > MAX_DEPTH) return [];
  const raw = node.attrs?.start;
  const start = typeof raw === 'number' && Number.isInteger(raw) && raw >= -MAX_START && raw <= MAX_START ? raw : 1;
  const items: SlideListItem[] = [];
  let skipped = false;
  for (const [idx, item] of node.content.entries()) {
    const blocks = item && typeof item === 'object' ? projectChildren(item.content, depth + 1) : [];
    if (blocks.length === 0) { skipped = true; continue; }
    items.push(style === 'task' ? { checked: item.attrs?.checked === true, blocks }
      : style === 'ordered' && skipped ? { value: start + idx, blocks } : { blocks });
  }
  if (items.length === 0) return [];
  return [style === 'ordered' ? { kind: 'list', style, start, items } : { kind: 'list', style, items }];
}

function projectBlock(node: JSONContent | null | undefined, depth: number): SlideBlock[] {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return [];
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'horizontalRule' || type === 'tableOfContents' || type === 'detailsContent') return [];
  if (type === 'taskView') return [{ kind: 'placeholder', label: 'Task view', note: EXIT_NOTE }];
  if (type === 'table') return [{ kind: 'placeholder', label: 'Table', note: EXIT_NOTE }];
  if (type === 'image' || MEDIA_TYPES.has(type)) return [{ kind: 'placeholder', label: mediaLabel(node) }];
  const listStyle = LIST_STYLES.get(type);
  if (listStyle) return projectList(node, listStyle, depth);
  if (type === 'paragraph' || type === 'heading' || type === 'text') {
    const runs = extractRuns(type === 'text' ? [node] : node.content, depth + 1);
    return hasText(runs) ? [type === 'heading' ? { kind: 'subheading', runs } : { kind: 'paragraph', runs }] : [];
  }
  if (type === 'blockquote' || type === 'callout') {
    const blocks = projectChildren(node.content, depth + 1);
    return blocks.length > 0 ? [{ kind: 'quote', blocks }] : [];
  }
  if (type === 'codeBlock') {
    const text = extractCode(node.content);
    return text.trim().length > 0 ? [{ kind: 'code', text }] : [];
  }
  if (type === 'details' || type === 'detailsSummary') {
    const summary = type === 'details' ? (Array.isArray(node.content) ? node.content.find((c) => c?.type === 'detailsSummary') : undefined) : node;
    const runs = extractRuns(summary?.content, depth + 1);
    return hasText(runs) ? [{ kind: 'toggle', runs }] : [];
  }
  return [{ kind: 'placeholder', label: 'Embedded item' }];
}

/** Projects a document title and TipTap JSON into inert presentation slides. */
export function documentSlides(title: string | null | undefined, json: JSONContent | null | undefined): Slide[] {
  const fallback = cleanTitle(title);
  const slides: Slide[] = [];
  let current: Slide | null = null;
  const flush = () => { if (current) { slides.push(current); current = null; } };
  for (const node of Array.isArray(json?.content) ? json.content : []) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'horizontalRule') { flush(); continue; }
    if (node.type === 'heading' && (node.attrs?.level === 1 || node.attrs?.level === 2)) {
      const runs = extractRuns(node.content, 0), heading = plainText(runs);
      if (!heading) continue;
      flush();
      current = { title: heading, ...(runs.some((r) => r.kind === 'mention') ? { titleRuns: runs } : {}), blocks: [] };
      continue;
    }
    const projected = projectBlock(node, 0);
    if (projected.length === 0) continue;
    if (!current) current = { title: fallback, blocks: [] };
    current.blocks.push(...projected);
  }
  flush();
  return slides.length > 0 ? slides : [{ title: fallback, blocks: [] }];
}
