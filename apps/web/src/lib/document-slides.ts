import type { JSONContent } from '@tiptap/core';
import { claimsEmbed, embedOfNode } from '@deft/doc-schema/embeds';
import { NativeMentionKindSchema, nativeMentionPlaceholder, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';

/** A mention keeps what it names: the slide asks for the name as the page does, so only whoever may read it is told. */
export type InlineRun = { kind: 'text'; text: string } | { kind: 'code'; text: string } | { kind: 'break' } | { kind: 'mention'; of: NativeMentionKind; id: string };
export type SlideImageBlock = { kind: 'image'; fileId: string | null; src: string | null; alt: string };
export type SlideListItem = { checked?: boolean; value?: number; blocks: SlideBlock[] };
export type SlideTableTaskItem = { checked: boolean; parts: SlideTableCellPart[] };
export type SlideTableCellPart =
  | { kind: 'runs'; runs: InlineRun[] }
  | { kind: 'code'; text: string }
  | SlideImageBlock
  | { kind: 'taskList'; items: SlideTableTaskItem[] };
export type SlideTableCell = {
  header: boolean;
  parts: SlideTableCellPart[];
  colSpan?: number;
  rowSpan?: number;
};
export type SlideTableRow = { cells: SlideTableCell[] };
export type TableHeaderScope = 'col' | 'row';
export type PlacedTableCell = {
  cell: SlideTableCell;
  row: number;
  col: number;
  colSpan: number;
  rowSpan: number;
  colEnd: number;
  rowEnd: number;
  scope?: TableHeaderScope;
  id?: string;
  headers?: string[];
};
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
  if (typeof src !== 'string') return null;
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
const cellHasContent = (cell: SlideTableCell) => cell.parts.length > 0;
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

function projectImage(node: JSONContent, insideClosedToggle = false): SlideBlock[] {
  const fileId = rawFileId(node);
  if (!fileId && (embedOfNode(node) || claimsEmbed(node.attrs?.src))) {
    return [{ kind: 'placeholder', label: 'Embed' }];
  }
  const src = fileId ? null : outsideImageSrc(node.attrs?.src);
  if (!fileId && src && insideClosedToggle) {
    return [{ kind: 'placeholder', label: 'Image' }];
  }
  const hasLoadableSource = Boolean((fileId && fileId.trim()) || src);
  const cleanedAlt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.replace(/\s+/g, ' ').trim() : '';
  const alt = hasLoadableSource && cleanedAlt ? cleanedAlt : 'Image';
  return [{ kind: 'image', fileId, src, alt }];
}

function appendCellPart(parts: SlideTableCellPart[], part: SlideTableCellPart): void {
  if (part.kind === 'runs') {
    if (!hasText(part.runs)) return;
    const prev = parts[parts.length - 1];
    if (prev?.kind === 'runs') {
      prev.runs.push({ kind: 'break' });
      for (const run of part.runs) prev.runs.push(run);
    } else {
      parts.push(part);
    }
    return;
  }
  if (part.kind === 'code') {
    if (part.text.trim().length > 0) parts.push(part);
    return;
  }
  if (part.kind === 'taskList') {
    if (part.items.length > 0) parts.push(part);
    return;
  }
  parts.push(part);
}

function extractCellParts(
  nodes: readonly JSONContent[] | undefined,
  depth: number,
  insideClosedToggle: boolean,
): SlideTableCellPart[] {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return [];
  const parts: SlideTableCellPart[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const type = typeof node.type === 'string' ? node.type : '';
    if (type === 'horizontalRule' || type === 'tableOfContents') continue;
    if (type === 'paragraph' || type === 'heading' || type === 'detailsSummary') {
      appendCellPart(parts, { kind: 'runs', runs: extractRuns(node.content, depth + 1) });
    } else if (type === 'text' || type === 'nativeMention' || type === 'mention' || type === 'hardBreak') {
      appendCellPart(parts, { kind: 'runs', runs: extractRuns([node], depth + 1) });
    } else if (type === 'codeBlock') {
      const code = extractCode(node.content);
      if (code.trim().length > 0) appendCellPart(parts, { kind: 'code', text: code });
    } else if (type === 'taskList') {
      if (Array.isArray(node.content)) {
        const items: SlideTableTaskItem[] = [];
        for (const item of node.content) {
          if (!item || typeof item !== 'object') continue;
          const itemParts = extractCellParts(item.content, depth + 1, insideClosedToggle);
          if (itemParts.length > 0) {
            items.push({ checked: item.attrs?.checked === true, parts: itemParts });
          }
        }
        if (items.length > 0) parts.push({ kind: 'taskList', items });
      }
    } else if (type === 'bulletList' || type === 'orderedList') {
      if (Array.isArray(node.content)) {
        for (const item of node.content) {
          if (item && typeof item === 'object') {
            for (const nestedPart of extractCellParts(item.content, depth + 1, insideClosedToggle)) {
              appendCellPart(parts, nestedPart);
            }
          }
        }
      }
    } else if (type === 'blockquote' || type === 'callout') {
      for (const nestedPart of extractCellParts(node.content, depth + 1, insideClosedToggle)) {
        appendCellPart(parts, nestedPart);
      }
    } else if (type === 'details') {
      const childClosed = insideClosedToggle || node.attrs?.open !== true;
      if (Array.isArray(node.content)) {
        for (const child of node.content) {
          if (!child || typeof child !== 'object') continue;
          if (child.type === 'detailsSummary') {
            appendCellPart(parts, { kind: 'runs', runs: extractRuns(child.content, depth + 1) });
          } else if (child.type === 'detailsContent') {
            for (const nestedPart of extractCellParts(child.content, depth + 1, childClosed)) {
              appendCellPart(parts, nestedPart);
            }
          } else {
            for (const nestedPart of extractCellParts([child], depth + 1, childClosed)) {
              appendCellPart(parts, nestedPart);
            }
          }
        }
      }
    } else if (type === 'detailsContent') {
      const childClosed = insideClosedToggle || node.attrs?.open !== true;
      for (const nestedPart of extractCellParts(node.content, depth + 1, childClosed)) {
        appendCellPart(parts, nestedPart);
      }
    } else if (type === 'image') {
      for (const block of projectImage(node, insideClosedToggle)) {
        if (block.kind === 'image') {
          parts.push(block);
        } else if (block.kind === 'placeholder') {
          appendCellPart(parts, { kind: 'runs', runs: [{ kind: 'text', text: block.label }] });
        }
      }
    } else if (MEDIA_TYPES.has(type)) {
      appendCellPart(parts, { kind: 'runs', runs: [{ kind: 'text', text: mediaLabel(node) }] });
    } else if (type === 'taskView') {
      appendCellPart(parts, { kind: 'runs', runs: [{ kind: 'text', text: 'Task view' }] });
    } else if (type === 'table') {
      appendCellPart(parts, { kind: 'runs', runs: [{ kind: 'text', text: 'Table' }] });
    } else {
      appendCellPart(parts, { kind: 'runs', runs: [{ kind: 'text', text: 'Item' }] });
    }
  }
  return parts;
}

/** Places table cells onto a 2D grid and computes HTML header associations. */
export function placeTableRows(
  rows: readonly SlideTableRow[],
  tableId = '0',
): { placed: PlacedTableCell[][]; totalCols: number; headRowCount: number } {
  const rowCount = rows.length;
  const occupied: boolean[][] = Array.from({ length: rowCount }, () => []);
  const grid: Array<Array<PlacedTableCell | undefined>> = Array.from({ length: rowCount }, () => []);
  const placed: PlacedTableCell[][] = [];
  const allItems: PlacedTableCell[] = [];
  let totalCols = 0;

  for (let r = 0; r < rowCount; r += 1) {
    const row = rows[r]!;
    const placedRow: PlacedTableCell[] = [];
    let col = 0;
    for (const cell of row.cells) {
      while (occupied[r]![col]) col += 1;
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      const rowSpan = Math.max(1, Math.min(cell.rowSpan ?? 1, rowCount - r));
      const colEnd = col + colSpan;
      const rowEnd = r + rowSpan;
      totalCols = Math.max(totalCols, colEnd);
      const item: PlacedTableCell = { cell, row: r, col, colSpan, rowSpan, colEnd, rowEnd };
      for (let dr = 0; dr < rowSpan; dr += 1) {
        for (let dc = 0; dc < colSpan; dc += 1) {
          occupied[r + dr]![col + dc] = true;
          grid[r + dr]![col + dc] = item;
        }
      }
      placedRow.push(item);
      allItems.push(item);
      col = colEnd;
    }
    placed.push(placedRow);
  }

  const hasColDataBelow = (item: PlacedTableCell): boolean => {
    for (let r = item.rowEnd; r < rowCount; r += 1) {
      for (let c = item.col; c < item.colEnd; c += 1) {
        const other = grid[r]?.[c];
        if (other && !other.cell.header) return true;
      }
    }
    return false;
  };

  const hasRowDataRight = (item: PlacedTableCell): boolean => {
    for (let r = item.row; r < item.rowEnd; r += 1) {
      for (let c = item.colEnd; c < totalCols; c += 1) {
        const other = grid[r]?.[c];
        if (other && !other.cell.header) return true;
      }
    }
    return false;
  };

  const hasNonEmptyRowDataLeft = (item: PlacedTableCell): boolean => {
    for (let r = item.row; r < item.rowEnd; r += 1) {
      for (let c = 0; c < item.col; c += 1) {
        const other = grid[r]?.[c];
        if (other && !other.cell.header && cellHasContent(other.cell)) return true;
      }
    }
    return false;
  };

  const isRowBandAllHeaders = (r0: number, r1: number): boolean => {
    let sawAny = false;
    for (let r = r0; r < r1; r += 1) {
      for (let c = 0; c < totalCols; c += 1) {
        const other = grid[r]?.[c];
        if (!other) continue;
        sawAny = true;
        if (!other.cell.header) return false;
      }
    }
    return sawAny;
  };

  const hasAnyCellBelow = (item: PlacedTableCell): boolean => {
    for (let r = item.rowEnd; r < rowCount; r += 1) {
      for (let c = item.col; c < item.colEnd; c += 1) {
        if (grid[r]?.[c]) return true;
      }
    }
    return false;
  };

  const rowBandHasSiblingColHeader = (item: PlacedTableCell): boolean => {
    const seen = new Set<PlacedTableCell>([item]);
    for (let r = item.row; r < item.rowEnd; r += 1) {
      for (let c = 0; c < totalCols; c += 1) {
        const other = grid[r]?.[c];
        if (!other || seen.has(other)) continue;
        seen.add(other);
        if (other.cell.header && hasColDataBelow(other)) return true;
      }
    }
    return false;
  };

  const headerKind = new Map<PlacedTableCell, TableHeaderScope>();
  for (const item of allItems) {
    if (!item.cell.header || !cellHasContent(item.cell)) continue;
    const colDataBelow = hasColDataBelow(item);
    const rowDataRight = hasRowDataRight(item);
    const nonEmptyDataLeft = hasNonEmptyRowDataLeft(item);

    if (colDataBelow && !rowDataRight && !nonEmptyDataLeft) {
      headerKind.set(item, 'col');
    } else if (rowDataRight && !colDataBelow && !nonEmptyDataLeft) {
      headerKind.set(item, 'row');
    } else if (
      !colDataBelow
      && !rowDataRight
      && isRowBandAllHeaders(item.row, item.rowEnd)
      && hasAnyCellBelow(item)
      && rowBandHasSiblingColHeader(item)
    ) {
      headerKind.set(item, 'col');
    }
  }

  const hasDataRowBefore = (rowIndex: number): boolean => {
    for (let r = 0; r < rowIndex; r += 1) {
      for (let c = 0; c < totalCols; c += 1) {
        const other = grid[r]?.[c];
        if (other && !other.cell.header) return true;
      }
    }
    return false;
  };

  const hasNarrowerColHeaderAbove = (item: PlacedTableCell): boolean => {
    const seen = new Set<PlacedTableCell>();
    for (let r = 0; r < item.row; r += 1) {
      for (let c = item.col; c < item.colEnd; c += 1) {
        const above = grid[r]?.[c];
        if (!above || seen.has(above)) continue;
        seen.add(above);
        if (headerKind.get(above) !== 'col' || above.rowEnd > item.row) continue;
        if (above.col > item.col || above.colEnd < item.colEnd) return true;
      }
    }
    return false;
  };

  const topColHeaders = new Set<PlacedTableCell>();
  for (const [item, kind] of headerKind) {
    if (kind === 'col' && !hasDataRowBefore(item.row) && !hasNarrowerColHeaderAbove(item)) {
      topColHeaders.add(item);
    }
  }

  let headRowCount = 0;
  let maxHeaderReach = -1;
  for (let r = 0; r < placed.length; r += 1) {
    const row = placed[r]!;
    if (row.length === 0) {
      if (r > maxHeaderReach) break;
      if (maxHeaderReach === r) headRowCount = r + 1;
      continue;
    }
    if (!row.every((item) => item.cell.header && (headerKind.get(item) !== 'col' || topColHeaders.has(item)))) break;
    for (const item of row) {
      maxHeaderReach = Math.max(maxHeaderReach, item.rowEnd - 1);
    }
    if (maxHeaderReach === r) {
      headRowCount = r + 1;
    }
  }

  const hasAnyHeader = headerKind.size > 0;
  let useExplicitHeaders = false;
  if (hasAnyHeader) {
    for (const item of allItems) {
      if (item.colSpan > 1 || item.rowSpan > 1) {
        useExplicitHeaders = true;
        break;
      }
      const kind = headerKind.get(item);
      if (kind === 'col' && !topColHeaders.has(item)) {
        useExplicitHeaders = true;
        break;
      }
    }
  }

  if (hasAnyHeader && !useExplicitHeaders) {
    for (const [item, kind] of headerKind) {
      if (kind === 'col') {
        for (let r = 0; r < item.row; r += 1) {
          const above = grid[r]?.[item.col];
          if (above && above !== item && headerKind.get(above) === 'col') {
            useExplicitHeaders = true;
            break;
          }
        }
      } else {
        for (let c = 0; c < item.col; c += 1) {
          const left = grid[item.row]?.[c];
          if (left && left !== item && headerKind.get(left) === 'row') {
            useExplicitHeaders = true;
            break;
          }
        }
      }
      if (useExplicitHeaders) break;
    }
  }

  if (!hasAnyHeader) {
    return { placed, totalCols, headRowCount };
  }

  if (!useExplicitHeaders) {
    for (const [item, kind] of headerKind) {
      item.scope = kind;
    }
    return { placed, totalCols, headRowCount };
  }

  for (const item of allItems) {
    if (item.cell.header) {
      item.id = `slide-table-${tableId}-h-${item.row}-${item.col}`;
    }
  }

  const topHeaderHasSubHeader = new Set<PlacedTableCell>();
  for (const sub of topColHeaders) {
    for (const anc of topColHeaders) {
      if (
        anc !== sub
        && anc.rowEnd <= sub.row
        && anc.col <= sub.col
        && anc.colEnd >= sub.colEnd
        && (anc.colEnd - anc.col) > (sub.colEnd - sub.col)
      ) {
        topHeaderHasSubHeader.add(anc);
      }
    }
  }

  const collectColHeadersAbove = (beforeRow: number, col: number, out: Set<PlacedTableCell>): void => {
    const activeMidSpans: Array<{ col: number; colEnd: number }> = [];
    const visited = new Set<PlacedTableCell>();
    for (let r = beforeRow - 1; r >= 0; r -= 1) {
      const h = grid[r]?.[col];
      if (!h || visited.has(h)) continue;
      visited.add(h);
      if (headerKind.get(h) !== 'col' || h.rowEnd > beforeRow) continue;

      if (topColHeaders.has(h)) {
        const replaced = !topHeaderHasSubHeader.has(h)
          && activeMidSpans.some((m) => m.col === h.col && m.colEnd === h.colEnd);
        if (!replaced) out.add(h);
      } else {
        const shadowed = activeMidSpans.some((m) => m.col <= h.col && m.colEnd >= h.colEnd);
        if (!shadowed) {
          out.add(h);
          activeMidSpans.push({ col: h.col, colEnd: h.colEnd });
        }
      }
    }
  };

  for (const target of allItems) {
    const covered = new Set<PlacedTableCell>();
    const targetKind = headerKind.get(target);

    if (targetKind === 'col') {
      if (topColHeaders.has(target)) {
        for (const h of topColHeaders) {
          if (h !== target && h.rowEnd <= target.row && h.col <= target.col && h.colEnd >= target.colEnd) {
            covered.add(h);
          }
        }
      } else {
        const activeSpans: Array<{ col: number; colEnd: number }> = [];
        const visited = new Set<PlacedTableCell>();
        for (let r = target.row - 1; r >= 0; r -= 1) {
          const h = grid[r]?.[target.col];
          if (!h || visited.has(h)) continue;
          visited.add(h);
          if (headerKind.get(h) !== 'col' || h.rowEnd > target.row) continue;
          if (
            h.col <= target.col
            && h.colEnd >= target.colEnd
            && (h.colEnd - h.col) > (target.colEnd - target.col)
          ) {
            const shadowed = topColHeaders.has(h)
              ? !topHeaderHasSubHeader.has(h) && activeSpans.some((m) => m.col === h.col && m.colEnd === h.colEnd)
              : activeSpans.some((m) => m.col <= h.col && m.colEnd >= h.colEnd);
            if (!shadowed) {
              covered.add(h);
              if (!topColHeaders.has(h)) activeSpans.push({ col: h.col, colEnd: h.colEnd });
            }
          }
        }
      }
    } else if (targetKind === 'row') {
      for (let c = target.col; c < target.colEnd; c += 1) {
        collectColHeadersAbove(target.row, c, covered);
      }
      for (let c = target.col - 1; c >= 0; c -= 1) {
        const h = grid[target.row]?.[c];
        if (
          h
          && h !== target
          && headerKind.get(h) === 'row'
          && h.colEnd <= target.col
          && h.row <= target.row
          && h.rowEnd >= target.rowEnd
        ) {
          covered.add(h);
        }
      }
    } else if (!target.cell.header) {
      for (let c = target.col; c < target.colEnd; c += 1) {
        collectColHeadersAbove(target.row, c, covered);
      }
      for (let r = target.row; r < target.rowEnd; r += 1) {
        for (let c = target.col - 1; c >= 0; c -= 1) {
          const h = grid[r]?.[c];
          if (h && headerKind.get(h) === 'row' && h.colEnd <= target.col) {
            covered.add(h);
          }
        }
      }
    }

    covered.delete(target);
    if (covered.size > 0) {
      const ids = Array.from(covered)
        .sort((a, b) => (a.row - b.row) || (a.col - b.col))
        .map((h) => h.id)
        .filter((id): id is string => typeof id === 'string');
      if (ids.length > 0) {
        target.headers = ids;
      }
    }
  }

  return { placed, totalCols, headRowCount };
}

function projectTable(node: JSONContent, depth: number, insideClosedToggle: boolean): SlideBlock[] {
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

      const parts = extractCellParts(cellNode.content, depth + 1, insideClosedToggle);
      cells.push({
        header: cellNode.type === 'tableHeader',
        parts,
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

const projectChildren = (
  nodes: readonly JSONContent[] | undefined,
  depth: number,
  insideClosedToggle: boolean,
): SlideBlock[] =>
  Array.isArray(nodes) && depth <= MAX_DEPTH ? nodes.flatMap((child) => projectBlock(child, depth, insideClosedToggle)) : [];

function projectList(
  node: JSONContent,
  style: 'bullet' | 'ordered' | 'task',
  depth: number,
  insideClosedToggle: boolean,
): SlideBlock[] {
  if (!Array.isArray(node.content) || depth > MAX_DEPTH) return [];
  const raw = node.attrs?.start;
  const start = typeof raw === 'number' && Number.isInteger(raw) && raw >= -MAX_START && raw <= MAX_START ? raw : 1;
  const items: SlideListItem[] = [];
  let skipped = false;
  for (const [idx, item] of node.content.entries()) {
    const blocks = item && typeof item === 'object' ? projectChildren(item.content, depth + 1, insideClosedToggle) : [];
    if (blocks.length === 0) { skipped = true; continue; }
    items.push(style === 'task' ? { checked: item.attrs?.checked === true, blocks }
      : style === 'ordered' && skipped ? { value: start + idx, blocks } : { blocks });
  }
  if (items.length === 0) return [];
  return [style === 'ordered' ? { kind: 'list', style, start, items } : { kind: 'list', style, items }];
}

function projectBlock(node: JSONContent | null | undefined, depth: number, insideClosedToggle = false): SlideBlock[] {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return [];
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'horizontalRule' || type === 'tableOfContents') return [];
  if (type === 'taskView') return [{ kind: 'placeholder', label: 'Task view', note: EXIT_NOTE }];
  if (type === 'table') return projectTable(node, depth, insideClosedToggle);
  if (type === 'image') return projectImage(node, insideClosedToggle);
  if (MEDIA_TYPES.has(type)) return [{ kind: 'placeholder', label: mediaLabel(node) }];
  const listStyle = LIST_STYLES.get(type);
  if (listStyle) return projectList(node, listStyle, depth, insideClosedToggle);
  if (type === 'paragraph' || type === 'heading' || type === 'text') {
    const runs = extractRuns(type === 'text' ? [node] : node.content, depth + 1);
    return hasText(runs) ? [type === 'heading' ? { kind: 'subheading', runs } : { kind: 'paragraph', runs }] : [];
  }
  if (type === 'blockquote' || type === 'callout') {
    const blocks = projectChildren(node.content, depth + 1, insideClosedToggle);
    return blocks.length > 0 ? [{ kind: 'quote', blocks }] : [];
  }
  if (type === 'codeBlock') {
    const text = extractCode(node.content);
    return text.trim().length > 0 ? [{ kind: 'code', text }] : [];
  }
  if (type === 'detailsContent') {
    return projectChildren(node.content, depth + 1, insideClosedToggle || node.attrs?.open !== true);
  }
  if (type === 'details') {
    const childClosed = insideClosedToggle || node.attrs?.open !== true;
    const children = Array.isArray(node.content) ? node.content : [];
    const summaryNode = children.find((c) => c?.type === 'detailsSummary');
    const runs = extractRuns(summaryNode?.content, depth + 1);
    const blocks = children.flatMap((c) => {
      if (!c || typeof c !== 'object' || c === summaryNode) return [];
      return c.type === 'detailsContent' ? projectChildren(c.content, depth + 1, childClosed) : projectBlock(c, depth + 1, childClosed);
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
