// TipTap JSON -> Word (.docx) builder using MIT-licensed `docx` (Lane IMPEX).
//
// Receives an already viewer-scrubbed TipTap JSON tree (task views replaced
// with standard tables, native mentions replaced with viewer-safe text,
// table-of-contents resolved, and unauthorized images replaced with
// placeholders), plus a map of pre-verified raster image payloads.
// Never performs any DB or network I/O.
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
  type IParagraphOptions,
  type ParagraphChild,
} from 'docx';
import type { jsonToText } from '@deft/doc-schema';
import { sanitizeXmlText, scaleImageDimensions, type DocxImageFormat } from './impex-image.js';
import { appPublicUrl } from './public-url.js';

type JSONContent = Parameters<typeof jsonToText>[0];
type DocxBlock = Paragraph | Table;

export type DocxEmbeddedImage = {
  data: Uint8Array;
  type: DocxImageFormat;
  width: number;
  height: number;
};

export type BuildDocxInput = {
  title: string;
  content: JSONContent;
  images: ReadonlyMap<string, DocxEmbeddedImage>;
};

const MAX_LIST_DEPTH = 8;
const MAX_TREE_DEPTH = 40;
const ORDERED_REF = 'deft-ordered-list';
const BULLET_REF = 'deft-bullet-list';

function buildNumbering() {
  return {
    config: [
      {
        reference: ORDERED_REF,
        levels: Array.from({ length: MAX_LIST_DEPTH }, (_, level) => ({
          level,
          format: level % 3 === 0 ? LevelFormat.DECIMAL : level % 3 === 1 ? LevelFormat.LOWER_LETTER : LevelFormat.LOWER_ROMAN,
          text: `%${level + 1}.`,
          alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      },
      {
        reference: BULLET_REF,
        levels: Array.from({ length: MAX_LIST_DEPTH }, (_, level) => ({
          level,
          format: LevelFormat.BULLET,
          text: level % 3 === 0 ? '\u2022' : level % 3 === 1 ? '\u25E6' : '\u25AA',
          alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      },
    ],
  };
}

/** Resolve a link href to an absolute http(s)/mailto URL safe for Word hyperlinks, or null. */
function safeDocxHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\/d\/[0-9a-f-]{36}(?:#[A-Za-z0-9_-]{1,128})?$/i.test(trimmed)) {
    const base = appPublicUrl();
    if (base && (base.startsWith('https://') || base.startsWith('http://'))) {
      return `${base}${trimmed}`;
    }
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

type InlineStyle = {
  bold?: boolean;
  italics?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  highlight?: boolean;
  link?: string | null;
};

function marksToStyle(marks: JSONContent['marks']): InlineStyle {
  const style: InlineStyle = {};
  if (!Array.isArray(marks)) return style;
  for (const mark of marks) {
    if (!mark || typeof mark.type !== 'string') continue;
    switch (mark.type) {
      case 'bold': style.bold = true; break;
      case 'italic': style.italics = true; break;
      case 'underline': style.underline = true; break;
      case 'strike': style.strike = true; break;
      case 'code': style.code = true; break;
      case 'highlight': style.highlight = true; break;
      case 'link': style.link = safeDocxHref(mark.attrs?.href); break;
    }
  }
  return style;
}

function makeTextRun(text: string, style: InlineStyle): TextRun {
  const clean = sanitizeXmlText(text);
  return new TextRun({
    text: clean,
    bold: style.bold,
    italics: style.italics,
    underline: style.underline ? { type: UnderlineType.SINGLE } : style.link ? { type: UnderlineType.SINGLE } : undefined,
    strike: style.strike,
    font: style.code ? 'Courier New' : undefined,
    color: style.link ? '1D4ED8' : undefined,
    highlight: style.highlight ? 'yellow' : undefined,
    shading: style.code ? { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' } : undefined,
  });
}

function renderInlineChildren(nodes: JSONContent[] | undefined): ParagraphChild[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const children: ParagraphChild[] = [];
  for (const node of nodes) {
    if (!node) continue;
    if (node.type === 'text') {
      const text = typeof node.text === 'string' ? node.text : '';
      if (!text) continue;
      const style = marksToStyle(node.marks);
      const run = makeTextRun(text, style);
      if (style.link) {
        children.push(new ExternalHyperlink({ link: style.link, children: [run] }));
      } else {
        children.push(run);
      }
    } else if (node.type === 'hardBreak') {
      children.push(new TextRun({ break: 1 }));
    } else if (Array.isArray(node.content)) {
      children.push(...renderInlineChildren(node.content));
    }
  }
  return children;
}

type BlockContext = {
  images: ReadonlyMap<string, DocxEmbeddedImage>;
  depth: number;
  indentLeft?: number;
  blockquote?: boolean;
  calloutShading?: boolean;
};

function mergeParagraphStyle(base: IParagraphOptions, ctx: BlockContext): IParagraphOptions {
  const indent = ctx.indentLeft
    ? { ...(base.indent ?? {}), left: (typeof base.indent?.left === 'number' ? base.indent.left : 0) + ctx.indentLeft }
    : base.indent;
  const border = ctx.blockquote
    ? { left: { color: '9CA3AF', space: 10, style: BorderStyle.SINGLE, size: 12 }, ...(base.border ?? {}) }
    : base.border;
  const shading = ctx.calloutShading && !base.shading
    ? { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' }
    : base.shading;
  return { ...base, indent, border, shading };
}

function renderListItems(
  items: JSONContent[] | undefined,
  kind: 'bullet' | 'ordered' | 'task',
  level: number,
  ctx: BlockContext,
): DocxBlock[] {
  if (!Array.isArray(items) || ctx.depth > MAX_TREE_DEPTH) return [];
  const out: DocxBlock[] = [];
  const clampedLevel = Math.min(level, MAX_LIST_DEPTH - 1);
  for (const item of items) {
    if (!item || !Array.isArray(item.content)) continue;
    const checked = item.attrs?.checked === true;
    let firstParagraphHandled = false;
    for (const child of item.content) {
      if (!child) continue;
      if (child.type === 'paragraph' && !firstParagraphHandled) {
        firstParagraphHandled = true;
        const inline = renderInlineChildren(child.content);
        if (kind === 'task') {
          const prefix = new TextRun({ text: checked ? '\u2611 ' : '\u2610 ', bold: true });
          out.push(new Paragraph(mergeParagraphStyle({
            children: [prefix, ...inline],
            indent: { left: 360 * (clampedLevel + 1) },
            spacing: { after: 60 },
          }, ctx)));
        } else {
          out.push(new Paragraph(mergeParagraphStyle({
            children: inline,
            numbering: { reference: kind === 'ordered' ? ORDERED_REF : BULLET_REF, level: clampedLevel },
            spacing: { after: 60 },
          }, ctx)));
        }
      } else if (child.type === 'bulletList') {
        out.push(...renderListItems(child.content, 'bullet', level + 1, { ...ctx, depth: ctx.depth + 1 }));
      } else if (child.type === 'orderedList') {
        out.push(...renderListItems(child.content, 'ordered', level + 1, { ...ctx, depth: ctx.depth + 1 }));
      } else if (child.type === 'taskList') {
        out.push(...renderListItems(child.content, 'task', level + 1, { ...ctx, depth: ctx.depth + 1 }));
      } else {
        out.push(...renderBlock(child, {
          ...ctx,
          depth: ctx.depth + 1,
          indentLeft: (ctx.indentLeft ?? 0) + 360 * (clampedLevel + 1),
        }));
      }
    }
    if (!firstParagraphHandled) {
      out.push(new Paragraph(mergeParagraphStyle({
        children: kind === 'task' ? [new TextRun({ text: checked ? '\u2611' : '\u2610' })] : [],
        numbering: kind === 'task' ? undefined : { reference: kind === 'ordered' ? ORDERED_REF : BULLET_REF, level: clampedLevel },
        spacing: { after: 60 },
      }, ctx)));
    }
  }
  return out;
}

function renderCodeBlock(node: JSONContent, ctx: BlockContext): DocxBlock[] {
  const raw = (node.content ?? []).map((child) => (typeof child.text === 'string' ? child.text : '')).join('');
  const lines = sanitizeXmlText(raw).split(/\r?\n/);
  const language = typeof node.attrs?.language === 'string' ? sanitizeXmlText(node.attrs.language.trim()) : '';
  const runs: ParagraphChild[] = [];
  if (language) {
    runs.push(new TextRun({ text: language, font: 'Courier New', size: 18, color: '6B7280', italics: true }));
    runs.push(new TextRun({ break: 1 }));
  }
  lines.forEach((line, idx) => {
    runs.push(new TextRun({ text: line || ' ', font: 'Courier New', size: 19 }));
    if (idx < lines.length - 1) runs.push(new TextRun({ break: 1 }));
  });
  return [
    new Paragraph(mergeParagraphStyle({
      children: runs,
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' },
      border: {
        top: { color: 'D1D5DB', size: 4, space: 6, style: BorderStyle.SINGLE },
        bottom: { color: 'D1D5DB', size: 4, space: 6, style: BorderStyle.SINGLE },
        left: { color: 'D1D5DB', size: 4, space: 8, style: BorderStyle.SINGLE },
        right: { color: 'D1D5DB', size: 4, space: 8, style: BorderStyle.SINGLE },
      },
      spacing: { before: 120, after: 120 },
    }, ctx)),
  ];
}

function renderTable(node: JSONContent, ctx: BlockContext): DocxBlock[] {
  const rawRows = Array.isArray(node.content) ? node.content.filter((r) => r?.type === 'tableRow') : [];
  if (rawRows.length === 0) return [];
  const rows: TableRow[] = [];
  for (const rowNode of rawRows) {
    const rawCells = Array.isArray(rowNode.content)
      ? rowNode.content.filter((c) => c?.type === 'tableCell' || c?.type === 'tableHeader')
      : [];
    if (rawCells.length === 0) continue;
    const isHeaderRow = rawCells.every((c) => c.type === 'tableHeader');
    const cells = rawCells.map((cellNode) => {
      const isHeader = cellNode.type === 'tableHeader';
      const colspan = typeof cellNode.attrs?.colspan === 'number' && cellNode.attrs.colspan > 1
        ? Math.min(50, Math.floor(cellNode.attrs.colspan)) : undefined;
      const rowspan = typeof cellNode.attrs?.rowspan === 'number' && cellNode.attrs.rowspan > 1
        ? Math.min(50, Math.floor(cellNode.attrs.rowspan)) : undefined;
      const cellChildren = (cellNode.content ?? []).flatMap((child) =>
        renderBlock(child, { images: ctx.images, depth: ctx.depth + 1 }),
      );
      if (cellChildren.length === 0) cellChildren.push(new Paragraph({}));
      return new TableCell({
        children: cellChildren,
        columnSpan: colspan,
        rowSpan: rowspan,
        shading: isHeader ? { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' } : undefined,
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
      });
    });
    rows.push(new TableRow({ children: cells, tableHeader: isHeaderRow }));
  }
  if (rows.length === 0) return [];
  return [
    new Table({
      rows,
      width: { size: 100, type: WidthType.PERCENTAGE },
    }),
    new Paragraph({ spacing: { after: 80 } }),
  ];
}

function renderImage(node: JSONContent, ctx: BlockContext): DocxBlock[] {
  const fileId = typeof node.attrs?.fileId === 'string' && node.attrs.fileId ? node.attrs.fileId : null;
  const alt = typeof node.attrs?.alt === 'string' ? sanitizeXmlText(node.attrs.alt.trim()) : '';
  const src = typeof node.attrs?.src === 'string' ? node.attrs.src.trim() : null;
  if (fileId) {
    const embedded = ctx.images.get(fileId);
    if (embedded) {
      const dims = scaleImageDimensions(embedded.width, embedded.height, 580, 700);
      return [
        new Paragraph(mergeParagraphStyle({
          children: [
            new ImageRun({
              type: embedded.type,
              data: embedded.data,
              transformation: { width: dims.width, height: dims.height },
              altText: alt ? { title: alt, description: alt, name: alt } : undefined,
            }),
          ],
          spacing: { before: 120, after: 120 },
        }, ctx)),
      ];
    }
  }
  const safeHref = safeDocxHref(src);
  if (safeHref) {
    const label = alt ? `[Image: ${alt}]` : `[Image: ${safeHref}]`;
    return [
      new Paragraph(mergeParagraphStyle({
        children: [new ExternalHyperlink({ link: safeHref, children: [makeTextRun(label, { link: safeHref, italics: true })] })],
        spacing: { before: 80, after: 80 },
      }, ctx)),
    ];
  }
  const placeholder = alt ? `[Image not available: ${alt}]` : '[Image not available]';
  return [
    new Paragraph(mergeParagraphStyle({
      children: [new TextRun({ text: placeholder, italics: true, color: '6B7280' })],
      spacing: { before: 80, after: 80 },
    }, ctx)),
  ];
}

function renderBlock(node: JSONContent, ctx: BlockContext): DocxBlock[] {
  if (!node || ctx.depth > MAX_TREE_DEPTH) return [];
  switch (node.type) {
    case 'heading': {
      const level = Number(node.attrs?.level);
      const heading = level === 1
        ? HeadingLevel.HEADING_1
        : level === 2
          ? HeadingLevel.HEADING_2
          : HeadingLevel.HEADING_3;
      return [
        new Paragraph(mergeParagraphStyle({
          heading,
          children: renderInlineChildren(node.content),
          spacing: { before: 200, after: 100 },
        }, ctx)),
      ];
    }
    case 'paragraph': {
      return [
        new Paragraph(mergeParagraphStyle({
          children: renderInlineChildren(node.content),
          spacing: { after: 100 },
        }, ctx)),
      ];
    }
    case 'bulletList':
      return renderListItems(node.content, 'bullet', 0, ctx);
    case 'orderedList':
      return renderListItems(node.content, 'ordered', 0, ctx);
    case 'taskList':
      return renderListItems(node.content, 'task', 0, ctx);
    case 'blockquote':
      return (node.content ?? []).flatMap((child) =>
        renderBlock(child, {
          ...ctx,
          depth: ctx.depth + 1,
          indentLeft: (ctx.indentLeft ?? 0) + 360,
          blockquote: true,
        }),
      );
    case 'codeBlock':
      return renderCodeBlock(node, ctx);
    case 'horizontalRule':
      return [
        new Paragraph({
          border: { bottom: { color: 'D1D5DB', size: 6, space: 1, style: BorderStyle.SINGLE } },
          spacing: { before: 120, after: 120 },
        }),
      ];
    case 'table':
      return renderTable(node, ctx);
    case 'image':
      return renderImage(node, ctx);
    case 'callout': {
      const emoji = typeof node.attrs?.emoji === 'string' && node.attrs.emoji.trim()
        ? sanitizeXmlText(node.attrs.emoji.trim().slice(0, 16))
        : '\uD83D\uDCA1';
      const inner = (node.content ?? []).flatMap((child) =>
        renderBlock(child, { images: ctx.images, depth: ctx.depth + 1 }),
      );
      if (inner.length === 0) inner.push(new Paragraph({}));
      const cellChildren: DocxBlock[] = [
        new Paragraph({
          children: [new TextRun({ text: `${emoji} Note`, bold: true })],
          spacing: { after: 60 },
        }),
        ...inner,
      ];
      return [
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            new TableRow({
              children: [
                new TableCell({
                  children: cellChildren,
                  shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' },
                  margins: { top: 100, bottom: 100, left: 160, right: 160 },
                  borders: {
                    left: { color: '6B7280', size: 12, style: BorderStyle.SINGLE },
                    top: { color: 'E5E7EB', size: 4, style: BorderStyle.SINGLE },
                    right: { color: 'E5E7EB', size: 4, style: BorderStyle.SINGLE },
                    bottom: { color: 'E5E7EB', size: 4, style: BorderStyle.SINGLE },
                  },
                }),
              ],
            }),
          ],
        }),
        new Paragraph({ spacing: { after: 100 } }),
      ];
    }
    case 'details': {
      const summaryNode = (node.content ?? []).find((c) => c?.type === 'detailsSummary');
      const contentNode = (node.content ?? []).find((c) => c?.type === 'detailsContent');
      const out: DocxBlock[] = [];
      if (summaryNode) {
        out.push(new Paragraph(mergeParagraphStyle({
          children: [new TextRun({ text: '\u25B8 ', bold: true }), ...renderInlineChildren(summaryNode.content)],
          spacing: { before: 120, after: 60 },
        }, ctx)));
      }
      if (contentNode && Array.isArray(contentNode.content)) {
        out.push(...contentNode.content.flatMap((child) =>
          renderBlock(child, {
            ...ctx,
            depth: ctx.depth + 1,
            indentLeft: (ctx.indentLeft ?? 0) + 360,
          }),
        ));
      }
      return out;
    }
    default: {
      if (Array.isArray(node.content)) {
        return node.content.flatMap((child) => renderBlock(child, { ...ctx, depth: ctx.depth + 1 }));
      }
      return [];
    }
  }
}

/** Build a `.docx` Buffer from a scrubbed TipTap JSON document and verified image map. */
export async function buildDocxBuffer(input: BuildDocxInput): Promise<Buffer> {
  const title = sanitizeXmlText(input.title.trim() || 'Untitled');
  const children: DocxBlock[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun({ text: title, bold: true })],
      spacing: { after: 200 },
    }),
  ];
  const ctx: BlockContext = { images: input.images, depth: 0 };
  for (const node of input.content.content ?? []) {
    children.push(...renderBlock(node, ctx));
  }
  const doc = new Document({
    title,
    numbering: buildNumbering(),
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}
