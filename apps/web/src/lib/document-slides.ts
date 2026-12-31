import type { JSONContent } from '@tiptap/core';
import { claimsEmbed, embedOfNode } from '@deft/doc-schema/embeds';
import { NativeMentionKindSchema, nativeMentionPlaceholder, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';

/** A mention keeps what it names: the slide asks for the name as the page does, so only whoever may read it is told. */
export type InlineRun = { kind: 'text'; text: string } | { kind: 'code'; text: string } | { kind: 'break' } | { kind: 'mention'; of: NativeMentionKind; id: string };
export type SlideImageBlock = { kind: 'image'; fileId: string | null; src: string | null; alt: string; caption?: string };
export type SlideListItem = { checked?: boolean; value?: number; blocks: SlideBlock[] };
export type SlideTableCell = {
  header: boolean;
  runs: InlineRun[];
  images?: SlideImageBlock[];
  colSpan?: number;
  rowSpan?: number;
};
export type SlideTableRow = { cells: SlideTableCell[] };
export type SlideBlock =
  | { kind: 'paragraph'; runs: InlineRun[] }
  | { kind: 'subheading'; runs: InlineRun[] }
  | { kind: 'toggle'; runs: InlineRun[]; blocks?: SlideBlock[] }
  | { kind: 'list'; style: 'bullet' | 'ordered' | 'task'; start?: number; items: SlideListItem[] }
  | { kind: 'quote'; blocks: SlideBlock[] }
  | { kind: 'code'; text: string }
  | SlideImageBlock
  | { kind: 'table'; rows: SlideTableRow[]; truncated?: boolean }
  | { kind: 'placeholder'; label: string; note?: string };
/** `titleRuns`: the title again, where it names somebody or something. */
export type Slide = { title: string; titleRuns?: InlineRun[]; blocks: SlideBlock[] };

const MAX_DEPTH = 16;
const MAX_START = 2_147_483_647;
export const MAX_TABLE_ROWS = 20;
export const MAX_TABLE_COLS = 10;
const EXIT_NOTE = 'Exit to view in the document.';
const LIST_STYLES = new Map<string, 'bullet' | 'ordered' | 'task'>([['bulletList', 'bullet'], ['orderedList', 'ordered'], ['taskList', 'task']]);
const MEDIA_TYPES = new Set(['video', 'audio', 'file', 'embed', 'iframe']);

/** External images load only from https URLs, matching the document image view. */
export function outsideImageSrc(src: unknown): string | null {
  if (typeof src !== 'string' || !src || /[\p{Cc}]/u.test(src)) return null;
  try {
    return new URL(src).protocol === 'https:' ? src : null;
  } catch {
    return null;
  }
}

const cleanTitle = (value: string | null | undefined) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '') || 'Untitled';
const rawFileId = (node: JSONContent): string | null =>
  typeof node.attrs?.fileId === 'string' && node.attrs.fileId !== '' ? node.attrs.fileId : null;
const isEmbedImage = (node: JSONContent) =>
  node.type === 'image' && !rawFileId(node) && (Boolean(embedOfNode(node)) || claimsEmbed(node.attrs?.src));
const parseSpan = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : 1;
const hasText = (runs: readonly InlineRun[]) => runs.some((r) => r.kind === 'mention' || (r.kind !== 'break' && r.text.trim().length > 0));
const cellHasContent = (cell: SlideTableCell) => hasText(cell.runs) || Boolean(cell.images && cell.images.length > 0);
const plainText = (runs: readonly InlineRun[]) => runs.map((r) => (r.kind === 'break' ? ' ' : r.kind === 'mention' ? nativeMentionPlaceholder(r.of) : r.text)).join('').replace(/\s+/g, ' ').trim();
/** What names nothing says what the page says of it. */
function mentionRun(node: JSONContent): InlineRun {
  const of = NativeMentionKindSchema.safeParse(node.attrs?.kind), id = ResourceOpaqueIdSchema.safeParse(node.attrs?.id);
  return of.success && id.success ? { kind: 'mention', of: of.data, id: id.data } : { kind: 'text', text: 'Unavailable reference' };
}
const mediaLabel = (node: JSONContent) => (node.type === 'image' ? (isEmbedImage(node) ? 'Embed' : 'Image') : node.type === 'embed' ? 'Embed' : 'Media');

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

function projectImage(node: JSONContent): SlideBlock[] {
  const fileId = rawFileId(node);
  if (!fileId && (embedOfNode(node) || claimsEmbed(node.attrs?.src))) {
    return [{ kind: 'placeholder', label: 'Embed' }];
  }
  const src = fileId ? null : outsideImageSrc(node.attrs?.src);
  const hasLoadableSource = Boolean((fileId && fileId.trim()) || src);
  const cleanedAlt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.replace(/\s+/g, ' ').trim() : '';
  const cleanedCaption = typeof node.attrs?.caption === 'string' ? node.attrs.caption.replace(/\s+/g, ' ').trim() : '';
  const alt = hasLoadableSource && cleanedAlt ? cleanedAlt : 'Image';
  const caption = hasLoadableSource
    ? (cleanedCaption || (cleanedAlt && cleanedAlt.toLowerCase() !== 'image' ? cleanedAlt : ''))
    : '';
  return [{ kind: 'image', fileId, src, alt, ...(caption ? { caption } : {}) }];
}

function extractCellContent(nodes: readonly JSONContent[] | undefined, depth: number): { runs: InlineRun[]; images: SlideImageBlock[] } {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return { runs: [], images: [] };
  const chunks: InlineRun[][] = [];
  const images: SlideImageBlock[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const type = typeof node.type === 'string' ? node.type : '';
    if (type === 'horizontalRule' || type === 'tableOfContents') continue;
    if (type === 'paragraph' || type === 'heading' || type === 'detailsSummary') {
      chunks.push(extractRuns(node.content, depth + 1));
    } else if (type === 'text' || type === 'nativeMention' || type === 'mention' || type === 'hardBreak') {
      chunks.push(extractRuns([node], depth + 1));
    } else if (type === 'codeBlock') {
      const code = extractCode(node.content).trim();
      if (code) chunks.push([{ kind: 'code', text: code }]);
    } else if (type === 'bulletList' || type === 'orderedList' || type === 'taskList') {
      if (Array.isArray(node.content)) {
        for (const item of node.content) {
          if (item && typeof item === 'object') {
            const nested = extractCellContent(item.content, depth + 1);
            if (hasText(nested.runs)) chunks.push(nested.runs);
            for (const image of nested.images) images.push(image);
          }
        }
      }
    } else if (type === 'blockquote' || type === 'callout' || type === 'details' || type === 'detailsContent') {
      const nested = extractCellContent(node.content, depth + 1);
      if (hasText(nested.runs)) chunks.push(nested.runs);
      for (const image of nested.images) images.push(image);
    } else if (type === 'image') {
      for (const block of projectImage(node)) {
        if (block.kind === 'image') {
          images.push(block);
        } else if (block.kind === 'placeholder') {
          chunks.push([{ kind: 'text', text: block.label }]);
        }
      }
    } else if (MEDIA_TYPES.has(type)) {
      chunks.push([{ kind: 'text', text: mediaLabel(node) }]);
    } else if (type === 'taskView') {
      chunks.push([{ kind: 'text', text: 'Task view' }]);
    } else if (type === 'table') {
      chunks.push([{ kind: 'text', text: 'Table' }]);
    } else {
      chunks.push([{ kind: 'text', text: 'Item' }]);
    }
  }
  const runs: InlineRun[] = [];
  for (const chunk of chunks) {
    if (!hasText(chunk)) continue;
    if (runs.length > 0) runs.push({ kind: 'break' });
    for (const run of chunk) runs.push(run);
  }
  return { runs, images };
}

function projectTable(node: JSONContent, depth: number): SlideBlock[] {
  if (!Array.isArray(node.content) || depth > MAX_DEPTH) return [];
  const occupied: boolean[][] = Array.from({ length: MAX_TABLE_ROWS }, () =>
    Array.from({ length: MAX_TABLE_COLS }, () => false),
  );
  const rows: SlideTableRow[] = [];
  let truncated = false;
  for (const rowNode of node.content) {
    if (!rowNode || typeof rowNode !== 'object' || rowNode.type !== 'tableRow') continue;
    const cellNodes = Array.isArray(rowNode.content)
      ? rowNode.content.filter(
        (cell): cell is JSONContent => Boolean(cell && typeof cell === 'object' && (cell.type === 'tableHeader' || cell.type === 'tableCell')),
      )
      : [];
    const rowIndex = rows.length;
    const hasSpannedSlot = rowIndex < MAX_TABLE_ROWS && occupied[rowIndex]!.some(Boolean);
    if (cellNodes.length === 0 && !hasSpannedSlot) continue;
    if (rowIndex >= MAX_TABLE_ROWS) {
      truncated = true;
      break;
    }

    const cells: SlideTableCell[] = [];
    let col = 0;
    for (const cellNode of cellNodes) {
      while (col < MAX_TABLE_COLS && occupied[rowIndex]![col]) col += 1;
      if (col >= MAX_TABLE_COLS) {
        truncated = true;
        break;
      }

      const rawColSpan = parseSpan(cellNode.attrs?.colspan);
      const rawRowSpan = parseSpan(cellNode.attrs?.rowspan);
      let maxAvailableColSpan = 0;
      while (
        col + maxAvailableColSpan < MAX_TABLE_COLS
        && maxAvailableColSpan < rawColSpan
        && !occupied[rowIndex]![col + maxAvailableColSpan]
      ) {
        maxAvailableColSpan += 1;
      }
      if (col + rawColSpan > MAX_TABLE_COLS) truncated = true;
      const colSpan = Math.max(1, maxAvailableColSpan);

      if (rowIndex + rawRowSpan > MAX_TABLE_ROWS) truncated = true;
      const rowSpan = Math.min(rawRowSpan, MAX_TABLE_ROWS - rowIndex);

      for (let dr = 0; dr < rowSpan; dr += 1) {
        for (let dc = 0; dc < colSpan; dc += 1) {
          occupied[rowIndex + dr]![col + dc] = true;
        }
      }

      const { runs, images } = extractCellContent(cellNode.content, depth + 1);
      cells.push({
        header: cellNode.type === 'tableHeader',
        runs,
        ...(images.length > 0 ? { images } : {}),
        ...(colSpan > 1 ? { colSpan } : {}),
        ...(rowSpan > 1 ? { rowSpan } : {}),
      });
      col += colSpan;
    }
    rows.push({ cells });
  }

  for (let r = 0; r < rows.length; r += 1) {
    const remaining = rows.length - r;
    for (const cell of rows[r]!.cells) {
      if (cell.rowSpan && cell.rowSpan > remaining) {
        if (remaining > 1) cell.rowSpan = remaining;
        else delete cell.rowSpan;
      }
    }
  }

  if (rows.length === 0) return [];
  if (!rows.some((row) => row.cells.some(cellHasContent))) {
    return truncated
      ? [{ kind: 'placeholder', label: 'Table', note: 'Showing part of the table — exit to view the full table.' }]
      : [];
  }
  return [truncated ? { kind: 'table', rows, truncated: true } : { kind: 'table', rows }];
}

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
  if (type === 'horizontalRule' || type === 'tableOfContents') return [];
  if (type === 'taskView') return [{ kind: 'placeholder', label: 'Task view', note: EXIT_NOTE }];
  if (type === 'table') return projectTable(node, depth);
  if (type === 'image') return projectImage(node);
  if (MEDIA_TYPES.has(type)) return [{ kind: 'placeholder', label: mediaLabel(node) }];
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
  if (type === 'detailsContent') return projectChildren(node.content, depth + 1);
  if (type === 'details') {
    const children = Array.isArray(node.content) ? node.content : [];
    const summaryNode = children.find((c) => c?.type === 'detailsSummary');
    const runs = extractRuns(summaryNode?.content, depth + 1);
    const blocks = children.flatMap((c) => {
      if (!c || typeof c !== 'object' || c === summaryNode) return [];
      return c.type === 'detailsContent' ? projectChildren(c.content, depth + 1) : projectBlock(c, depth + 1);
    });
    if (hasText(runs)) return [{ kind: 'toggle', runs, ...(blocks.length > 0 ? { blocks } : {}) }];
    return blocks;
  }
  if (type === 'detailsSummary') {
    const runs = extractRuns(node.content, depth + 1);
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
    for (const block of projected) current.blocks.push(block);
  }
  flush();
  return slides.length > 0 ? slides : [{ title: fallback, blocks: [] }];
}
