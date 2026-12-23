// Structural TipTap JSON sanitizer and Yjs-size document splitter for Lane IMPEX.
//
// Council findings addressed:
// - Opus H1/H2 / Neon B6 / Sol Add'l: schema validity alone does not bound
//   attributes or depth. We enforce max nesting depth (32), max total nodes
//   (15,000), table span caps (1..50), table cell cap (10,000), whitelisted link
//   attrs ({ href } only with strict protocol/UUID validation), string attr
//   length caps, removal of forged taskView/nativeMention/block IDs, and
//   complete removal of external remote image loads (`src`).
// - Sol #8 / Opus Edge / Neon B7.2: splitting measures actual encoded Yjs bytes
//   via `jsonToYDoc` + `encodedStateBytes`, splits oversized indivisible blocks
//   cleanly on Unicode-safe boundaries, and assigns fresh block IDs per part.
import {
  EMPTY_DOCUMENT,
  embedLinkParagraph,
  ensureBlockIds,
  getDocumentSchema,
  jsonToText,
  jsonToYDoc,
} from '@deft/doc-schema';
import { COLLAB_LIMITS, encodedStateBytes } from '../collab/limits.js';
import { IMAGE_PLACEHOLDER } from './document-images.js';

export type JSONContent = Parameters<typeof jsonToText>[0];

export const SANITIZE_LIMITS = {
  maxDepth: 32,
  maxNodes: 15_000,
  maxTableSpan: 50,
  maxTableCells: 10_000,
  maxAltChars: 1_000,
  maxEmojiChars: 16,
  maxLanguageChars: 64,
  maxListStart: 10_000,
  maxTitleChars: 500,
} as const;

const INTERNAL_DOC_LINK = /^\/d\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:#[A-Za-z0-9_.:-]{1,128})?$/i;
const SAFE_FRAGMENT = /^#[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_LANGUAGE = /^[A-Za-z0-9_+#.-]{1,64}$/;
const IMPORT_IMAGE_SENTINEL = /^deft-import:([A-Za-z0-9_-]{1,64})$/;
const DEFT_FILE_SCHEME = /^deft-file:([A-Za-z0-9_-]{1,200})$/;

export type SanitizeImportOptions = {
  /** Resolves a relative link href (e.g. Notion internal `.md` link) to `/d/<uuid>` (with optional `#fragment`) or null. */
  resolveInternalLink?: (rawHref: string) => string | null;
  /** Resolves an image's `src` or `deft-import:<token>` to an import image token belonging to THIS import, or null. */
  resolveImportImage?: (rawSrc: string) => string | null;
  /** Whether to collect `deft-file:<id>` references for same-org document-attachment round-trip copying on the main thread. */
  allowDeftFileRefs?: boolean;
};

export type SanitizeImportResult = {
  json: JSONContent;
  /** Leading H1 text extracted if the document starts with an H1. */
  leadingH1: string | null;
  /** Import image tokens (`deft-import:<token>` / Notion image tokens) referenced in the sanitized tree. */
  imageTokens: string[];
  /** Existing Deft `fileId`s referenced via `deft-file:<id>` (only populated when `allowDeftFileRefs` is true). */
  deftFileRefs: string[];
  droppedUnsafeCount: number;
  droppedRemoteImages: number;
  truncated: boolean;
};

/** Strips ASCII whitespace/control chars and validates link URL protocol. */
export function sanitizeLinkHref(
  raw: unknown,
  resolveInternalLink?: (rawHref: string) => string | null,
): { href: string | null; unsafe: boolean } {
  if (typeof raw !== 'string') return { href: null, unsafe: false };
  const trimmed = raw.trim();
  if (!trimmed) return { href: null, unsafe: false };

  // Check fragment-only first
  if (trimmed.startsWith('#')) {
    return SAFE_FRAGMENT.test(trimmed) ? { href: trimmed, unsafe: false } : { href: null, unsafe: true };
  }

  // Strip control characters and whitespace when checking protocol obfuscation (e.g. `\tjavascript:`)
  const compact = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) return { href: null, unsafe: false };

  // Explicitly block dangerous schemes before attempting relative resolution
  if (/^(?:javascript|vbscript|data|file|blob):/i.test(compact)) {
    return { href: null, unsafe: true };
  }
  // Block protocol-relative URLs (//evil.com)
  if (compact.startsWith('//')) {
    return { href: null, unsafe: true };
  }

  // Preserve valid Deft internal document links (/d/<uuid>[#fragment])
  if (INTERNAL_DOC_LINK.test(trimmed)) {
    return { href: trimmed, unsafe: false };
  }

  // Try Notion internal link resolver if present and not an explicit http(s)/mailto URL
  if (resolveInternalLink && !/^(?:https?|mailto):/i.test(compact)) {
    const resolved = resolveInternalLink(trimmed);
    if (resolved && INTERNAL_DOC_LINK.test(resolved)) {
      return { href: resolved, unsafe: false };
    }
    return { href: null, unsafe: false };
  }

  try {
    const parsed = new URL(compact);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return { href: parsed.href, unsafe: false };
    }
    return { href: null, unsafe: true };
  } catch {
    return { href: null, unsafe: false };
  }
}

function clampString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : cutAtSafe(cleaned, maxLen);
}

/** Cuts `text` to at most `maxChars` UTF-16 units without splitting a surrogate pair. */
export function cutAtSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

/** Normalizes a document title to single-line <= 500 chars, surrogate-safe. */
export function sanitizeDocumentTitle(raw: string | null | undefined, fallback = 'Untitled'): string {
  const oneLine = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return fallback;
  return cutAtSafe(oneLine, SANITIZE_LIMITS.maxTitleChars).trim() || fallback;
}

/** Sanitizes a version name ("Imported from ...") to single-line <= 200 chars. */
export function sanitizeImportVersionName(sourceFilename: string): string {
  const leaf = sourceFilename.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleanName = leaf
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleanName ? `Imported from ${cleanName}` : 'Imported document';
  return cutAtSafe(base, 200).trim();
}

function placeholderParagraph(alt: string | null, safeRemoteUrl?: string | null): JSONContent {
  if (safeRemoteUrl) {
    const label = alt ? `[Image: ${alt}]` : `[Image: ${safeRemoteUrl}]`;
    return {
      type: 'paragraph',
      content: [{ type: 'text', text: label, marks: [{ type: 'link', attrs: { href: safeRemoteUrl } }] }],
    };
  }
  return {
    type: 'paragraph',
    content: [{ type: 'text', text: alt ? `${IMAGE_PLACEHOLDER}: ${alt}` : IMAGE_PLACEHOLDER }],
  };
}

/**
 * Sanitizes a TipTap JSON tree from untrusted import input:
 * enforces depth, node count, table spans, safe link URLs, bounded attributes,
 * removes forged embeds/mentions/block IDs, and prevents remote image loads.
 */
export function sanitizeImportedJson(
  input: JSONContent,
  opts: SanitizeImportOptions = {},
): SanitizeImportResult {
  let nodeCount = 0;
  let droppedUnsafeCount = 0;
  let droppedRemoteImages = 0;
  let truncated = false;
  const imageTokenSet = new Set<string>();
  const deftFileRefSet = new Set<string>();

  const sanitizeMarks = (marks: JSONContent['marks']): JSONContent['marks'] | undefined => {
    if (!Array.isArray(marks) || marks.length === 0) return undefined;
    const out: NonNullable<JSONContent['marks']> = [];
    for (const mark of marks) {
      if (!mark || typeof mark.type !== 'string') continue;
      if (mark.type === 'link') {
        const checked = sanitizeLinkHref(mark.attrs?.href, opts.resolveInternalLink);
        if (checked.unsafe) droppedUnsafeCount += 1;
        if (checked.href) {
          // Whitelist ONLY `href`; drop `target`, `rel`, `class`, etc.
          out.push({ type: 'link', attrs: { href: checked.href } });
        }
        continue;
      }
      if (
        mark.type === 'bold'
        || mark.type === 'italic'
        || mark.type === 'underline'
        || mark.type === 'strike'
        || mark.type === 'code'
        || mark.type === 'highlight'
      ) {
        out.push({ type: mark.type });
      }
    }
    return out.length > 0 ? out : undefined;
  };

  const visitTable = (node: JSONContent, depth: number): JSONContent | null => {
    const rawRows = Array.isArray(node.content) ? node.content : [];
    const rows: JSONContent[] = [];
    let cellCount = 0;
    for (const row of rawRows) {
      if (nodeCount >= SANITIZE_LIMITS.maxNodes) { truncated = true; break; }
      if (!row || row.type !== 'tableRow') continue;
      const rawCells = Array.isArray(row.content) ? row.content : [];
      const cells: JSONContent[] = [];
      for (const cell of rawCells) {
        if (cellCount >= SANITIZE_LIMITS.maxTableCells || nodeCount >= SANITIZE_LIMITS.maxNodes) {
          truncated = true;
          break;
        }
        if (!cell || (cell.type !== 'tableCell' && cell.type !== 'tableHeader')) continue;
        cellCount += 1;
        nodeCount += 1;
        const colspanRaw = Number(cell.attrs?.colspan ?? 1);
        const rowspanRaw = Number(cell.attrs?.rowspan ?? 1);
        const colspan = Number.isFinite(colspanRaw) ? Math.max(1, Math.min(SANITIZE_LIMITS.maxTableSpan, Math.floor(colspanRaw))) : 1;
        const rowspan = Number.isFinite(rowspanRaw) ? Math.max(1, Math.min(SANITIZE_LIMITS.maxTableSpan, Math.floor(rowspanRaw))) : 1;
        const cellBody = visitList(cell.content, depth + 2);
        const content = cellBody.length > 0 ? cellBody : [{ type: 'paragraph' }];
        cells.push({
          type: cell.type,
          attrs: { colspan, rowspan, colwidth: null },
          content,
        });
      }
      if (cells.length > 0) {
        nodeCount += 1;
        rows.push({ type: 'tableRow', content: cells });
      }
    }
    if (rows.length === 0) return null;
    nodeCount += 1;
    return { type: 'table', content: rows };
  };

  const visitNode = (node: JSONContent, depth: number): JSONContent[] => {
    if (!node || typeof node.type !== 'string') return [];
    if (nodeCount >= SANITIZE_LIMITS.maxNodes) {
      truncated = true;
      return [];
    }
    if (depth > SANITIZE_LIMITS.maxDepth) {
      // Flatten overly deep nesting into plain paragraphs to prevent recursion DoS.
      const text = jsonToText(node).trim();
      if (!text) return [];
      nodeCount += 1;
      return [{ type: 'paragraph', content: [{ type: 'text', text: cutAtSafe(text, 10_000) }] }];
    }

    switch (node.type) {
      case 'text': {
        const text = typeof node.text === 'string' ? node.text : '';
        if (!text) return [];
        nodeCount += 1;
        const marks = sanitizeMarks(node.marks);
        return [marks ? { type: 'text', text, marks } : { type: 'text', text }];
      }
      case 'hardBreak': {
        nodeCount += 1;
        return [{ type: 'hardBreak' }];
      }
      case 'horizontalRule': {
        nodeCount += 1;
        return [{ type: 'horizontalRule' }];
      }
      case 'paragraph': {
        nodeCount += 1;
        const content = visitList(node.content, depth + 1);
        return [content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }];
      }
      case 'heading': {
        nodeCount += 1;
        const rawLevel = Number(node.attrs?.level ?? 1);
        const level = Number.isFinite(rawLevel) ? Math.max(1, Math.min(3, Math.floor(rawLevel))) : 1;
        const content = visitList(node.content, depth + 1);
        return [content.length > 0 ? { type: 'heading', attrs: { level }, content } : { type: 'heading', attrs: { level } }];
      }
      case 'codeBlock': {
        nodeCount += 1;
        const rawLang = clampString(node.attrs?.language, SANITIZE_LIMITS.maxLanguageChars);
        const language = rawLang && SAFE_LANGUAGE.test(rawLang) ? rawLang : null;
        const rawText = (node.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : '')).join('');
        return [{
          type: 'codeBlock',
          attrs: { language },
          ...(rawText ? { content: [{ type: 'text', text: rawText }] } : {}),
        }];
      }
      case 'blockquote': {
        nodeCount += 1;
        const content = visitList(node.content, depth + 1);
        return [content.length > 0 ? { type: 'blockquote', content } : { type: 'blockquote', content: [{ type: 'paragraph' }] }];
      }
      case 'bulletList': {
        nodeCount += 1;
        const content = visitList(node.content, depth + 1).filter((c) => c.type === 'listItem');
        return content.length > 0 ? [{ type: 'bulletList', content }] : [];
      }
      case 'orderedList': {
        nodeCount += 1;
        const rawStart = Number(node.attrs?.start ?? 1);
        const start = Number.isFinite(rawStart) ? Math.max(1, Math.min(SANITIZE_LIMITS.maxListStart, Math.floor(rawStart))) : 1;
        const content = visitList(node.content, depth + 1).filter((c) => c.type === 'listItem');
        return content.length > 0 ? [{ type: 'orderedList', attrs: { start }, content }] : [];
      }
      case 'listItem': {
        nodeCount += 1;
        const content = visitList(node.content, depth + 1);
        if (content.length === 0) return [{ type: 'listItem', content: [{ type: 'paragraph' }] }];
        if (content[0]!.type !== 'paragraph') {
          return [{ type: 'listItem', content: [{ type: 'paragraph' }, ...content] }];
        }
        return [{ type: 'listItem', content }];
      }
      case 'taskList': {
        nodeCount += 1;
        const content = visitList(node.content, depth + 1).filter((c) => c.type === 'taskItem');
        return content.length > 0 ? [{ type: 'taskList', content }] : [];
      }
      case 'taskItem': {
        nodeCount += 1;
        const checked = node.attrs?.checked === true;
        const content = visitList(node.content, depth + 1);
        if (content.length === 0) return [{ type: 'taskItem', attrs: { checked }, content: [{ type: 'paragraph' }] }];
        if (content[0]!.type !== 'paragraph') {
          return [{ type: 'taskItem', attrs: { checked }, content: [{ type: 'paragraph' }, ...content] }];
        }
        return [{ type: 'taskItem', attrs: { checked }, content }];
      }
      case 'callout': {
        nodeCount += 1;
        const emoji = clampString(node.attrs?.emoji, SANITIZE_LIMITS.maxEmojiChars) ?? '\uD83D\uDCA1';
        const content = visitList(node.content, depth + 1);
        return [{
          type: 'callout',
          attrs: { emoji },
          content: content.length > 0 ? content : [{ type: 'paragraph' }],
        }];
      }
      case 'details': {
        nodeCount += 1;
        const open = node.attrs?.open === true;
        const rawSummary = (node.content ?? []).find((c) => c?.type === 'detailsSummary');
        const rawBody = (node.content ?? []).find((c) => c?.type === 'detailsContent');
        const summaryInline = rawSummary ? visitList(rawSummary.content, depth + 2) : [];
        const bodyBlocks = rawBody ? visitList(rawBody.content, depth + 2) : [];
        return [{
          type: 'details',
          attrs: { open },
          content: [
            { type: 'detailsSummary', ...(summaryInline.length > 0 ? { content: summaryInline } : {}) },
            { type: 'detailsContent', content: bodyBlocks.length > 0 ? bodyBlocks : [{ type: 'paragraph' }] },
          ],
        }];
      }
      case 'table': {
        const table = visitTable(node, depth);
        return table ? [table] : [];
      }
      case 'tableOfContents': {
        nodeCount += 1;
        return [{ type: 'tableOfContents' }];
      }
      case 'taskView': {
        // Never allow untrusted imports to forge live taskView embeds.
        droppedUnsafeCount += 1;
        nodeCount += 1;
        return [{ type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'italic' }], text: '[Embedded task view omitted on import]' }] }];
      }
      case 'nativeMention': {
        // Never allow untrusted imports to forge internal nativeMention entity IDs.
        droppedUnsafeCount += 1;
        nodeCount += 1;
        return [{ type: 'text', text: '@mention' }];
      }
      case 'image': {
        nodeCount += 1;
        // An imported file never makes an embed: it reads as the plain link it was exported as.
        const embedLink = embedLinkParagraph(node);
        if (embedLink) return [embedLink];
        const alt = clampString(node.attrs?.alt, SANITIZE_LIMITS.maxAltChars);
        const title = clampString(node.attrs?.title, SANITIZE_LIMITS.maxAltChars);
        const rawFileId = typeof node.attrs?.fileId === 'string' ? node.attrs.fileId.trim() : '';
        const rawSrc = typeof node.attrs?.src === 'string' ? node.attrs.src.trim() : '';

        // 1. Mammoth sentinel `deft-import:<token>` (passed via src or fileId)
        const sentinelMatch = IMPORT_IMAGE_SENTINEL.exec(rawSrc) ?? IMPORT_IMAGE_SENTINEL.exec(rawFileId);
        if (sentinelMatch && opts.resolveImportImage) {
          const token = opts.resolveImportImage(sentinelMatch[0]);
          if (token) {
            imageTokenSet.add(token);
            return [{ type: 'image', attrs: { src: null, alt, title, fileId: `import:${token}` } }];
          }
        }

        // 2. Relative Notion image path via `resolveImportImage`
        if (rawSrc && opts.resolveImportImage) {
          const token = opts.resolveImportImage(rawSrc);
          if (token) {
            imageTokenSet.add(token);
            return [{ type: 'image', attrs: { src: null, alt, title, fileId: `import:${token}` } }];
          }
        }

        // 3. Markdown round-trip `deft-file:<id>` (verified on main thread against same-org document attachments only)
        if (opts.allowDeftFileRefs) {
          const candidateId = rawFileId && /^[A-Za-z0-9_-]{1,200}$/.test(rawFileId)
            ? rawFileId
            : DEFT_FILE_SCHEME.exec(rawSrc)?.[1] ?? null;
          if (candidateId) {
            deftFileRefSet.add(candidateId);
            return [{ type: 'image', attrs: { src: null, alt, title, fileId: `deft-ref:${candidateId}` } }];
          }
        }

        // 4. External/remote/unsafe image: NEVER keep `src` (prevents remote loads / tracking pixels / javascript:).
        if (rawSrc) {
          const checked = sanitizeLinkHref(rawSrc);
          if (checked.unsafe) droppedUnsafeCount += 1;
          else droppedRemoteImages += 1;
          return [placeholderParagraph(alt, checked.href && /^https?:\/\//i.test(checked.href) ? checked.href : null)];
        }
        return [placeholderParagraph(alt)];
      }
      default: {
        // Unknown node: drop wrapper, preserve safe child blocks/text if any.
        droppedUnsafeCount += 1;
        return visitList(node.content, depth + 1);
      }
    }
  };

  const visitList = (nodes: JSONContent[] | undefined, depth: number): JSONContent[] => {
    if (!Array.isArray(nodes) || nodes.length === 0) return [];
    const out: JSONContent[] = [];
    for (const child of nodes) {
      if (nodeCount >= SANITIZE_LIMITS.maxNodes) { truncated = true; break; }
      out.push(...visitNode(child, depth));
    }
    return out;
  };

  const sanitizedContent = visitList(input.content, 1);
  const candidateDoc: JSONContent = sanitizedContent.length > 0
    ? { type: 'doc', content: sanitizedContent }
    : EMPTY_DOCUMENT;

  // Extract leading H1 before canonical schema validation.
  let leadingH1: string | null = null;
  const first = candidateDoc.content?.[0];
  if (first && first.type === 'heading' && Number(first.attrs?.level) === 1) {
    const headingText = jsonToText(first).replace(/\s+/g, ' ').trim();
    if (headingText) leadingH1 = cutAtSafe(headingText, SANITIZE_LIMITS.maxTitleChars);
  }

  // Fit and validate against the canonical ProseMirror document schema.
  const schema = getDocumentSchema();
  const pmNode = schema.nodeFromJSON(candidateDoc);
  pmNode.check();
  const canonical = JSON.parse(JSON.stringify(pmNode.toJSON())) as JSONContent;

  return {
    json: canonical,
    leadingH1,
    imageTokens: [...imageTokenSet],
    deftFileRefs: [...deftFileRefSet],
    droppedUnsafeCount,
    droppedRemoteImages,
    truncated,
  };
}

/** Measures the exact encoded Yjs byte size of a valid document JSON tree. */
export function measureEncodedYjsBytes(json: JSONContent): number {
  const withIds = ensureBlockIds(json);
  const ydoc = jsonToYDoc(withIds);
  try {
    return encodedStateBytes(ydoc);
  } finally {
    ydoc.destroy();
  }
}

/** Splits an oversized single block (huge paragraph, codeBlock, or table) into smaller valid blocks. */
function splitOversizedBlock(block: JSONContent, targetBytes: number): JSONContent[] | null {
  const maxChunkChars = Math.max(4_000, Math.floor(targetBytes / 6));
  if (block.type === 'codeBlock') {
    const raw = (block.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : '')).join('');
    if (raw.length <= maxChunkChars) return null;
    const chunks: JSONContent[] = [];
    let offset = 0;
    while (offset < raw.length) {
      let end = Math.min(raw.length, offset + maxChunkChars);
      if (end < raw.length) {
        const nl = raw.lastIndexOf('\n', end);
        if (nl > offset + 1000) end = nl + 1;
        else {
          const code = raw.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
      }
      chunks.push({ type: 'codeBlock', attrs: block.attrs, content: [{ type: 'text', text: raw.slice(offset, end) }] });
      offset = end;
    }
    return chunks;
  }
  if (block.type === 'paragraph') {
    // Split inline text nodes cleanly preserving marks and surrogate pairs.
    const runs = block.content ?? [];
    const chunks: JSONContent[] = [];
    let currentRuns: JSONContent[] = [];
    let currentChars = 0;
    const flush = () => {
      if (currentRuns.length > 0) {
        chunks.push({ type: 'paragraph', content: currentRuns });
        currentRuns = [];
        currentChars = 0;
      }
    };
    for (const run of runs) {
      if (run.type !== 'text' || !run.text) {
        currentRuns.push(run);
        continue;
      }
      let pos = 0;
      while (pos < run.text.length) {
        const remaining = maxChunkChars - currentChars;
        if (remaining <= 0) {
          flush();
          continue;
        }
        let end = Math.min(run.text.length, pos + remaining);
        if (end < run.text.length) {
          const code = run.text.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
        if (end <= pos) end = Math.min(run.text.length, pos + 2);
        const piece = run.text.slice(pos, end);
        currentRuns.push(run.marks ? { type: 'text', text: piece, marks: run.marks } : { type: 'text', text: piece });
        currentChars += piece.length;
        pos = end;
        if (currentChars >= maxChunkChars) flush();
      }
    }
    flush();
    return chunks.length > 1 ? chunks : null;
  }
  if (block.type === 'table' && Array.isArray(block.content) && block.content.length > 2) {
    const header = block.content[0]!;
    const rows = block.content.slice(1);
    const mid = Math.ceil(rows.length / 2);
    return [
      { type: 'table', content: [header, ...rows.slice(0, mid)] },
      { type: 'table', content: [header, ...rows.slice(mid)] },
    ];
  }
  return null;
}

export type SplitDocumentPart = {
  title: string;
  json: JSONContent;
  sizeBytes: number;
};

/**
 * Ensures a sanitized document fits within the live Yjs cap (`docMaxBytes = 2 MiB`).
 * When over the cap, splits top-level blocks into Part 1 (keeping `title`) and
 * sub-page parts (`<title> (Part N)`), measuring every part with `encodedStateBytes`.
 */
export function splitDocumentToFit(
  json: JSONContent,
  title: string,
  maxBytes = COLLAB_LIMITS.docMaxBytes,
  maxParts = 25,
): SplitDocumentPart[] {
  const safeMax = Math.max(64 * 1024, maxBytes);
  const fullWithIds = ensureBlockIds(json);
  const fullSize = measureEncodedYjsBytes(fullWithIds);
  if (fullSize <= safeMax) {
    return [{ title, json: fullWithIds, sizeBytes: fullSize }];
  }

  // Target 75% of cap per chunk so Yjs overhead stays safely below `safeMax`.
  const targetBytes = Math.floor(safeMax * 0.75);
  const queue: JSONContent[] = [...(json.content ?? [])];
  const parts: SplitDocumentPart[] = [];
  let bucket: JSONContent[] = [];
  let estimatedJsonBytes = 0;

  const commitBucket = () => {
    if (bucket.length === 0) return;
    const partDoc = ensureBlockIds({ type: 'doc', content: bucket });
    const actualSize = measureEncodedYjsBytes(partDoc);
    if (actualSize > safeMax) {
      throw new Error('SPLIT_PART_TOO_LARGE');
    }
    const partIndex = parts.length + 1;
    const partTitle = partIndex === 1
      ? title
      : sanitizeDocumentTitle(`${title} (Part ${partIndex})`, `Part ${partIndex}`);
    parts.push({ title: partTitle, json: partDoc, sizeBytes: actualSize });
    bucket = [];
    estimatedJsonBytes = 0;
  };

  while (queue.length > 0) {
    if (parts.length >= maxParts) {
      throw new Error('TOO_MANY_SPLIT_PARTS');
    }
    const block = queue.shift()!;
    const blockJsonLen = Buffer.byteLength(JSON.stringify(block), 'utf8');

    // Check if this single block alone exceeds safeMax; if so, split it first.
    if (blockJsonLen > targetBytes / 2) {
      const singleSize = measureEncodedYjsBytes({ type: 'doc', content: [block] });
      if (singleSize > safeMax) {
        const subBlocks = splitOversizedBlock(block, targetBytes);
        if (!subBlocks || subBlocks.length <= 1) {
          throw new Error('ATOMIC_BLOCK_TOO_LARGE');
        }
        queue.unshift(...subBlocks);
        continue;
      }
    }

    if (bucket.length > 0 && estimatedJsonBytes + blockJsonLen > targetBytes) {
      const candidateSize = measureEncodedYjsBytes({ type: 'doc', content: [...bucket, block] });
      if (candidateSize > safeMax) {
        commitBucket();
      }
    }

    bucket.push(block);
    estimatedJsonBytes += blockJsonLen;

    // Double-check actual Yjs size when estimate approaches target.
    if (estimatedJsonBytes > targetBytes) {
      const actual = measureEncodedYjsBytes({ type: 'doc', content: bucket });
      if (actual > safeMax && bucket.length > 1) {
        const popped = bucket.pop()!;
        commitBucket();
        queue.unshift(popped);
      } else if (actual >= targetBytes) {
        commitBucket();
      }
    }
  }
  commitBucket();
  if (parts.length === 0) {
    const empty = ensureBlockIds(EMPTY_DOCUMENT);
    return [{ title, json: empty, sizeBytes: measureEncodedYjsBytes(empty) }];
  }
  return parts;
}
