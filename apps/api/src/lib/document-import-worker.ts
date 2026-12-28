// Isolated worker_threads parsing & conversion sandbox for Lane IMPEX.
//
// Runs ALL untrusted parsing off the main event loop inside a memory-capped,
// time-bounded Worker (Opus B1/B2, Sol #1):
// - Markdown (.md/.markdown) -> markdownToJsonForImport
// - HTML (.html/.htm) -> htmlToJsonForImport
// - Word (.docx) -> validateAndRepackageDocx + mammoth (externalFileAccess: false) -> htmlToJsonForImport
// - Zip (.zip) of Markdown, HTML and Word files, such as a Notion export or files downloaded from Google Drive ->
//   scanZipArchive (+ max 1 nested wrapper zip) -> hierarchy + link rewrite + raster image extraction. One file is
//   read at a time, and a file that can't be read is named in the report while the others go on.
// - Structural JSON sanitization + encoded Yjs size splitting (<= 2 MiB)
//
// Writes prepared sanitized JSON files and verified raster images to opaque
// files under `tempDir/out/`, returning a compact manifest to the main thread
// which performs all DB and `localFileStore` writes.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, posix } from 'node:path';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import {
  htmlToJsonForImport,
  markdownToJsonForImport,
  openLockedHtmlWindow,
} from '@deft/doc-schema';
import { COLLAB_LIMITS } from '../collab/limits.js';
import {
  lostInWords,
  nothingImportedMessage,
  skippedFile,
  skipReasonForCode,
  skipReasonForExtension,
  type ImportFileNote,
  type ImportSkipReason,
  type SkippedImportFile,
} from './document-import-skips.js';
import {
  sanitizeDocumentTitle,
  sanitizeImportedJson,
  splitDocumentToFit,
  type JSONContent,
} from './document-import-sanitize.js';
import { inspectRasterImage, type RasterMimeType } from './impex-image.js';
import {
  checkArchiveMagic,
  DOCX_ZIP_BUDGET,
  NOTION_ZIP_BUDGET,
  readValidatedEntryBuffer,
  scanZipArchive,
  streamValidatedEntryToFile,
  validateAndRepackageDocx,
  ZipSecurityError,
  type DocxLosses,
  type ScannedZipEntry,
  type UnpackMeter,
} from './impex-zip.js';

export type DetectedImportFormat = 'markdown' | 'html' | 'docx' | 'notion_zip';

export type WorkerImportRequest = {
  tempDir: string;
  inputPath: string;
  filename: string;
  formatHint?: DetectedImportFormat | null;
  compressedBytes: number;
  maxDocBytes?: number;
  /** Maximum cumulative bytes the worker may write under `tempDir` (bounded to the parent's `reserveStorage` reservation). */
  maxStagingBytes?: number;
  /** Files of the zip that ended an earlier attempt (`WorkerProgress`): skipped for this reason, never opened. */
  skipEntries?: Array<{ key: string; reason: ImportSkipReason }>;
};

export type WorkerPreparedFolder = {
  key: string;
  parentKey: string | null;
  name: string;
};

export type WorkerPreparedImage = {
  token: string;
  tempFilePath: string;
  filename: string;
  mimeType: RasterMimeType;
  sizeBytes: number;
  contentSha256: string;
};

export type WorkerPreparedDocument = {
  id: string;
  parentDocId: string | null;
  folderKey: string | null;
  title: string;
  jsonPath: string;
  sourceName: string;
  imageTokens: string[];
  deftFileRefs: string[];
  partIndex: number;
  totalParts: number;
};

export type WorkerImportReport = {
  format: DetectedImportFormat;
  skippedCsvs: string[];
  skippedOtherFiles: string[];
  /** Every file of a zip that became no doc and no picture in one, by name. */
  skipped: SkippedImportFile[];
  /** What was left out of a file that did become a doc. */
  notes: ImportFileNote[];
  droppedUnsafeCount: number;
  droppedRemoteImages: number;
  splitDocumentsCount: number;
  warnings: string[];
};

export type WorkerImportPlan = {
  format: DetectedImportFormat;
  containerFolderName: string | null;
  folders: WorkerPreparedFolder[];
  documents: WorkerPreparedDocument[];
  images: WorkerPreparedImage[];
  report: WorkerImportReport;
};

export type WorkerResponse =
  | { ok: true; plan: WorkerImportPlan }
  | { ok: false; status: 400 | 413; code: string; message: string };

/** Posted before each file of a zip is read, so the runner knows which file a dead or stuck worker was on. */
export type WorkerProgress = { readingEntry: string | null };

export const WORKER_IMPORT_LIMITS = {
  maxDirectTextBytes: 5 * 1024 * 1024,
  maxPageEntryBytes: 4 * 1024 * 1024,
  /** A Word file inside a zip: as large as one uploaded on its own. */
  maxDocxEntryBytes: 50 * 1024 * 1024,
  /** What the Word files of one zip may unpack to together. */
  maxTotalDocxUnpackedBytes: 150 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxTotalImageBytes: 50 * 1024 * 1024,
  maxImageCount: 150,
  maxResultingDocuments: 200,
  maxTotalJsonBytes: 25 * 1024 * 1024,
  maxWrapperZipBytes: 50 * 1024 * 1024,
  maxArchiveStagingBytes: 125 * 1024 * 1024,
  maxTextStagingBytes: 25 * 1024 * 1024,
  maxNestingDepth: 20,
  maxSkippedReportItems: 200,
  maxFolderNameChars: 200,
} as const;

class StagingBudget {
  private usedBytes = 0;
  constructor(private readonly maxBytes: number) {}
  remaining(): number {
    return Math.max(0, this.maxBytes - this.usedBytes);
  }
  consume(bytes: number): void {
    if (this.usedBytes + bytes > this.maxBytes) {
      throw new ImportParseError(413, 'PAYLOAD_TOO_LARGE', 'Imported content exceeds the staging size limit');
    }
    this.usedBytes += bytes;
  }
  /** Gives back the bytes of a file that was deleted again. */
  release(bytes: number): void {
    this.usedBytes = Math.max(0, this.usedBytes - bytes);
  }
}

const NOTION_ID_SUFFIX = /\s+([0-9a-f]{32})$/i;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const PAGE_MD_EXTENSIONS = new Set(['.md', '.markdown']);
const PAGE_HTML_EXTENSIONS = new Set(['.html', '.htm']);
const PAGE_DOCX_EXTENSIONS = new Set(['.docx']);
/** Confluence names an exported page `<title>_<page number>.html`, or just the number. A shorter number may be a year. */
const CONFLUENCE_PAGE_STEM = /^(?:.*_)?\d{5,}$/;
/** The line at the end of a page exported from Confluence. */
const CONFLUENCE_FOOTER = /Document generated by Confluence/;

class ImportParseError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ImportParseError';
  }
}

function stripNotionId(name: string): { clean: string; notionId: string | null } {
  const match = NOTION_ID_SUFFIX.exec(name);
  if (!match) return { clean: name.trim(), notionId: null };
  return {
    clean: name.slice(0, match.index).trim() || name.trim(),
    notionId: match[1]!.toLowerCase(),
  };
}

function decodeTextStrict(bytes: Buffer, allowLatin1Fallback = false): string {
  // Reject files with NUL bytes (binary garbage)
  if (bytes.includes(0x00)) {
    throw new ImportParseError(400, 'INVALID_TEXT_ENCODING', 'File contains binary data and is not valid text');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    if (allowLatin1Fallback) {
      // Allow windows-1252 only for HTML files (e.g. Word "Save as Web Page")
      const latin = new TextDecoder('windows-1252').decode(bytes);
      if (/<(?:html|head|body|p|div|h[1-6]|table)\b/i.test(latin.slice(0, 4096))) {
        return latin;
      }
    }
    throw new ImportParseError(400, 'INVALID_TEXT_ENCODING', 'File must be valid UTF-8 text');
  }
}

function titleFromFilename(filename: string): string {
  const base = basename(filename);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const { clean } = stripNotionId(stem);
  return sanitizeDocumentTitle(clean.replace(/[_]+/g, ' '), 'Untitled');
}

function dropDuplicateLeadingH1(json: JSONContent, title: string): JSONContent {
  const content = json.content;
  if (!Array.isArray(content) || content.length <= 1) return json;
  const first = content[0];
  if (!first || first.type !== 'heading' || Number(first.attrs?.level) !== 1) return json;
  const text = (first.content ?? []).map((n) => (typeof n.text === 'string' ? n.text : '')).join('').replace(/\s+/g, ' ').trim();
  if (text.toLowerCase() === title.trim().toLowerCase()) {
    return { ...json, content: content.slice(1) };
  }
  return json;
}

/** Extracts `import:<token>` and `deft-ref:<id>` references actually present in a specific split part's JSON. */
function collectPartImageRefs(json: JSONContent): { imageTokens: string[]; deftFileRefs: string[] } {
  const tokens = new Set<string>();
  const deftRefs = new Set<string>();
  const walk = (node: JSONContent) => {
    if (node.type === 'image' && typeof node.attrs?.fileId === 'string') {
      const fid = node.attrs.fileId;
      if (fid.startsWith('import:')) tokens.add(fid.slice('import:'.length));
      else if (fid.startsWith('deft-ref:')) deftRefs.add(fid.slice('deft-ref:'.length));
    }
    node.content?.forEach(walk);
  };
  walk(json);
  return { imageTokens: [...tokens], deftFileRefs: [...deftRefs] };
}

function safeDecodeUriComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Resolves a relative path from `baseDir` inside a ZIP archive; returns null if it escapes root or is malformed. */
function resolveRelativeZipPath(baseDir: string, rawRelative: string): { canonical: string; fragment: string | null } | null {
  const trimmed = rawRelative.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('#') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  const hashIdx = trimmed.indexOf('#');
  const withoutFrag = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFrag = hashIdx >= 0 ? trimmed.slice(hashIdx) : null;
  const fragment = rawFrag && /^#[A-Za-z0-9_.:-]{1,128}$/.test(rawFrag) ? rawFrag : null;
  const queryIdx = withoutFrag.indexOf('?');
  const pathPart = queryIdx >= 0 ? withoutFrag.slice(0, queryIdx) : withoutFrag;
  if (!pathPart) return null;

  const decoded = pathPart
    .split('/')
    .map((seg) => safeDecodeUriComponent(seg))
    .join('/')
    .normalize('NFC');
  if (/[\x00-\x1f\x7f\\]/.test(decoded)) return null;

  const joined = baseDir ? `${baseDir}/${decoded}` : decoded;
  const normalized = posix.normalize(joined);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return { canonical: normalized.toLowerCase(), fragment };
}

async function detectFormat(
  inputPath: string,
  filename: string,
  compressedBytes: number,
  hint?: DetectedImportFormat | null,
): Promise<DetectedImportFormat> {
  const magic = await checkArchiveMagic(inputPath);
  if (magic === 'ole') {
    throw new ImportParseError(400, 'ENCRYPTED_ARCHIVE', 'Password-protected or legacy binary .doc/.docx files are not supported');
  }
  const ext = extname(filename).toLowerCase();
  if (magic === 'zip') {
    // Distinguish `.docx` from Notion `.zip` by inspecting archive contents (Opus Edge: detect by content, not query param).
    if (ext === '.docx' || hint === 'docx') return 'docx';
    // Quick central-directory peek for [Content_Types].xml + word/document.xml.
    // Only the names are read here: the import itself unpacks and checks what it needs.
    const { zipfile, entries } = await scanZipArchive(inputPath, {
      ...NOTION_ZIP_BUDGET,
      outerCompressedBytes: compressedBytes,
    }, { reads: () => false });
    try {
      const keys = new Set(entries.map((e) => e.canonicalKey));
      if (keys.has('[content_types].xml') && keys.has('word/document.xml')) return 'docx';
      return 'notion_zip';
    } finally {
      try { zipfile.close(); } catch { /* ignore */ }
    }
  }
  if (hint === 'docx' || ext === '.docx') {
    throw new ImportParseError(400, 'INVALID_DOCX', 'The file is not a valid Word (.docx) document');
  }
  if (hint === 'notion_zip' || ext === '.zip') {
    throw new ImportParseError(400, 'INVALID_ARCHIVE', 'The file is not a valid ZIP archive');
  }
  if (ext === '.html' || ext === '.htm' || hint === 'html') return 'html';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt' || hint === 'markdown') return 'markdown';
  if (ext) {
    throw new ImportParseError(
      400,
      'UNSUPPORTED_FORMAT',
      'Unsupported file type. Import Markdown (.md), HTML (.html), Word (.docx), or a zip of them (.zip).',
    );
  }
  // Extensionless upload: sniff HTML vs Markdown
  const head = (await readFile(inputPath)).subarray(0, 1024).toString('utf8').trimStart();
  if (/^(?:<!doctype\s+html|<html[\s>])/i.test(head)) return 'html';
  return 'markdown';
}

/** The pictures taken out of an import so far. A token is used once, also after a picture is dropped again. */
type ImageStore = { list: WorkerPreparedImage[]; totalBytes: number; lastToken: number };
const newImageStore = (): ImageStore => ({ list: [], totalBytes: 0, lastToken: 0 });

type HtmlWindow = ReturnType<typeof openLockedHtmlWindow>['window'];

type ConvertedDocx = {
  json: JSONContent;
  dropped: number;
  /** `deft-import:<token>` -> token, for this file's own pictures only. */
  imageTokens: ReadonlyMap<string, string>;
  imageWarnings: string[];
  /** Pictures the reader could not open at all, such as one linked from outside the file. */
  unreadablePictures: number;
  skippedMacroOrExtraParts: number;
  lost: DocxLosses;
};

/** Reads one Word file: its pictures go to `outDir` and into `images`. Links to files outside it are never followed. */
async function convertDocx(
  filePath: string,
  compressedBytes: number,
  outDir: string,
  staging: StagingBudget,
  images: ImageStore,
  forZip: { unpackTotal?: { meter: UnpackMeter; maxBytes: number }; window?: HtmlWindow } = {},
): Promise<ConvertedDocx> {
  const { html, ...word } = await docxToHtml(filePath, compressedBytes, outDir, staging, images, forZip.unpackTotal);
  return { ...word, ...htmlToJsonForImport(html, forZip.window) };
}

/** The first half of convertDocx, on its own so that the Word file is let go before its HTML is read. */
async function docxToHtml(
  filePath: string,
  compressedBytes: number,
  outDir: string,
  staging: StagingBudget,
  images: ImageStore,
  unpackTotal: { meter: UnpackMeter; maxBytes: number } | undefined,
): Promise<Omit<ConvertedDocx, 'json' | 'dropped'> & { html: string }> {
  const imageTokens = new Map<string, string>(); // sentinel -> token
  const imageWarnings: string[] = [];
  // Word `.docx` import: validate & repackage canonically, then mammoth with externalFileAccess: false
  const { canonicalBuffer, skippedMacroOrExtraParts, lost } = await validateAndRepackageDocx(filePath, compressedBytes, { total: unpackTotal });

  // Serialize convertImage (concurrency 1) so multiple 10 MB images never buffer simultaneously (Neon B1.2).
  let imageChain = Promise.resolve();
  const mammothResult = await mammoth.convertToHtml(
    { buffer: canonicalBuffer },
    {
      externalFileAccess: false,
      includeEmbeddedStyleMap: false,
      styleMap: [
        "p[style-name='Title'] => h1:fresh",
        "p[style-name='Subtitle'] => h2:fresh",
      ],
      convertImage: mammoth.images.imgElement((element) => {
        const run = imageChain.then(async (): Promise<{ src: string }> => {
          if (images.list.length >= WORKER_IMPORT_LIMITS.maxImageCount) {
            imageWarnings.push('Some images exceeded the per-import image count limit and were skipped.');
            return { src: '' };
          }
          const rawBuf = await element.readAsBuffer();
          if (rawBuf.byteLength === 0 || rawBuf.byteLength > WORKER_IMPORT_LIMITS.maxImageBytes) {
            imageWarnings.push('An oversized image in the Word document was skipped.');
            return { src: '' };
          }
          if (images.totalBytes + rawBuf.byteLength > WORKER_IMPORT_LIMITS.maxTotalImageBytes) {
            imageWarnings.push('Total image size limit reached; remaining images were skipped.');
            return { src: '' };
          }
          const inspected = inspectRasterImage(`image-${images.lastToken + 1}`, rawBuf);
          if (!inspected) {
            imageWarnings.push('An unsupported or malformed embedded image (e.g. EMF/WMF/SVG) was skipped.');
            return { src: '' };
          }
          images.lastToken += 1;
          const token = `img${images.lastToken}`;
          const opaquePath = join(outDir, `${token}${inspected.extension}`);
          staging.consume(rawBuf.byteLength);
          await writeFile(opaquePath, rawBuf);
          images.totalBytes += rawBuf.byteLength;
          images.list.push({
            token,
            tempFilePath: opaquePath,
            filename: `image-${images.lastToken}${inspected.extension}`,
            mimeType: inspected.mimeType,
            sizeBytes: rawBuf.byteLength,
            contentSha256: inspected.contentSha256,
          });
          const sentinel = `deft-import:${token}`;
          imageTokens.set(sentinel, token);
          return { src: sentinel };
        });
        imageChain = run.then(() => undefined, () => undefined);
        return run;
      }),
    } as Parameters<typeof mammoth.convertToHtml>[1],
  );

  return {
    html: mammothResult.value,
    imageTokens,
    imageWarnings,
    unreadablePictures: mammothResult.messages.filter((m) => m.type === 'error').length,
    skippedMacroOrExtraParts,
    lost,
  };
}

async function runSingleFileImport(
  req: WorkerImportRequest,
  format: 'markdown' | 'html' | 'docx',
  outDir: string,
  staging: StagingBudget,
): Promise<WorkerImportPlan> {
  const maxDocBytes = req.maxDocBytes ?? COLLAB_LIMITS.docMaxBytes;
  const images = newImageStore();
  const notes: ImportFileNote[] = [];
  let wordImageTokens: ReadonlyMap<string, string> = new Map();
  let droppedUnsafeCount = 0;
  let droppedRemoteImages = 0;
  const warnings: string[] = [];
  let parsedJson: JSONContent;
  let extractedTitle: string | null = null;

  if (format === 'markdown' || format === 'html') {
    const fileStat = await stat(req.inputPath);
    if (fileStat.size > WORKER_IMPORT_LIMITS.maxDirectTextBytes) {
      throw new ImportParseError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Text imports are limited to ${Math.round(WORKER_IMPORT_LIMITS.maxDirectTextBytes / (1024 * 1024))} MB`,
      );
    }
    const rawBytes = await readFile(req.inputPath);
    const text = decodeTextStrict(rawBytes, format === 'html');
    if (format === 'markdown') {
      const mdRes = markdownToJsonForImport(text);
      parsedJson = mdRes.json;
      droppedUnsafeCount += mdRes.dropped;
      if (mdRes.htmlBlocksTruncated) {
        warnings.push('Some embedded HTML blocks exceeded the per-document limit and were omitted.');
      }
    } else {
      const htmlRes = htmlToJsonForImport(text);
      parsedJson = htmlRes.json;
      extractedTitle = htmlRes.title;
      droppedUnsafeCount += htmlRes.dropped;
    }
  } else {
    const word = await convertDocx(req.inputPath, req.compressedBytes, outDir, staging, images);
    parsedJson = word.json;
    droppedUnsafeCount += word.dropped;
    wordImageTokens = word.imageTokens;
    if (word.skippedMacroOrExtraParts > 0) {
      warnings.push(`Ignored ${word.skippedMacroOrExtraParts} unsupported or macro archive part(s) from the Word file.`);
    }
    warnings.push(...word.imageWarnings);
    const lost = lostInWords(word.lost, word.unreadablePictures);
    if (lost) notes.push({ name: basename(req.filename), detail: lost });
  }

  const sanitized = sanitizeImportedJson(parsedJson, {
    resolveImportImage: format === 'docx' ? (rawSrc) => wordImageTokens.get(rawSrc) ?? null : undefined,
    allowDeftFileRefs: format === 'markdown',
  });
  droppedUnsafeCount += sanitized.droppedUnsafeCount;
  droppedRemoteImages += sanitized.droppedRemoteImages;
  if (sanitized.truncated) {
    warnings.push('Document exceeded the structural node limit and was truncated.');
  }

  const fallbackTitle = titleFromFilename(req.filename);
  const finalTitle = sanitizeDocumentTitle(extractedTitle ?? sanitized.leadingH1 ?? fallbackTitle, fallbackTitle);
  const bodyJson = sanitized.leadingH1 && sanitized.leadingH1.toLowerCase() === finalTitle.toLowerCase()
    ? dropDuplicateLeadingH1(sanitized.json, finalTitle)
    : sanitized.json;

  let parts;
  try {
    parts = splitDocumentToFit(bodyJson, finalTitle, maxDocBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'ATOMIC_BLOCK_TOO_LARGE' || msg === 'SPLIT_PART_TOO_LARGE' || msg === 'TOO_MANY_SPLIT_PARTS') {
      throw new ImportParseError(413, 'TOO_LARGE', 'The document contains content too large to import');
    }
    throw err;
  }

  const rootDocId = randomUUID();
  const documents: WorkerPreparedDocument[] = [];
  let totalJsonBytes = 0;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const docId = i === 0 ? rootDocId : randomUUID();
    const jsonText = storableJsonText(part.json);
    const jsonBytes = Buffer.byteLength(jsonText, 'utf8');
    totalJsonBytes += jsonBytes;
    if (totalJsonBytes > WORKER_IMPORT_LIMITS.maxTotalJsonBytes) {
      throw new ImportParseError(413, 'PAYLOAD_TOO_LARGE', 'Imported content exceeds the maximum size limit');
    }
    const jsonPath = join(outDir, `doc-${docId}.json`);
    staging.consume(jsonBytes);
    await writeFile(jsonPath, jsonText, 'utf8');
    const refs = collectPartImageRefs(part.json);
    documents.push({
      id: docId,
      parentDocId: i === 0 ? null : rootDocId,
      folderKey: null,
      title: part.title,
      jsonPath,
      sourceName: basename(req.filename),
      imageTokens: refs.imageTokens,
      deftFileRefs: refs.deftFileRefs,
      partIndex: i + 1,
      totalParts: parts.length,
    });
  }

  // Keep only images actually referenced by at least one prepared part.
  const usedTokens = new Set(documents.flatMap((d) => d.imageTokens));
  const usedImages = images.list.filter((img) => usedTokens.has(img.token));

  return {
    format,
    containerFolderName: null,
    folders: [],
    documents,
    images: usedImages,
    report: {
      format,
      skippedCsvs: [],
      skippedOtherFiles: [],
      skipped: [],
      notes,
      droppedUnsafeCount,
      droppedRemoteImages,
      splitDocumentsCount: parts.length > 1 ? 1 : 0,
      warnings,
    },
  };
}

const GARBAGE_BEFORE_COLLECTING = 40 * 1024 * 1024;

/**
 * Between the files of a zip: gives back the memory of the files already read
 * once 40 MB of it has gathered. Left alone, V8 lets it grow to the worker's
 * whole heap before it collects, about 110 MB more for a zip of 200 files,
 * which a server with 512 MB does not have.
 */
function memoryKeeper(): () => void {
  let collect: () => void;
  try {
    setFlagsFromString('--expose-gc');
    collect = runInNewContext('gc') as () => void;
  } catch {
    return () => undefined;
  }
  const used = () => {
    const heap = getHeapStatistics();
    return heap.used_heap_size + heap.external_memory;
  };
  collect();
  let floor = used();
  return () => {
    if (used() < floor + GARBAGE_BEFORE_COLLECTING) return;
    collect();
    floor = used();
  };
}

type PageKind = 'md' | 'html' | 'docx';

function pageKindOf(ext: string): PageKind | null {
  if (PAGE_MD_EXTENSIONS.has(ext)) return 'md';
  if (PAGE_HTML_EXTENSIONS.has(ext)) return 'html';
  return PAGE_DOCX_EXTENSIONS.has(ext) ? 'docx' : null;
}

const depthOf = (dir: string): number => (dir ? dir.split('/').length : 0);

const isDiskFull = (err: unknown): boolean => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === 'ENOSPC' || code === 'EDQUOT';
};

/** Limits of the whole import: reaching one refuses it, where any other error is one file's own. */
const isWholeImportLimit = (err: unknown): boolean =>
  err instanceof ImportParseError && (err.code === 'PAYLOAD_TOO_LARGE' || err.code === 'TOO_MANY_DOCUMENTS');

/**
 * The document as JSON text, with NUL and lone surrogates replaced: an XML or
 * HTML file can spell them, and the database stores neither.
 */
function storableJsonText(json: JSONContent): string {
  return JSON.stringify(json).replace(/\\\\|\\u0000|\\ud[89a-f][0-9a-f]{2}/g, (match) => (match === '\\\\' ? match : '\ufffd'));
}

/** Drops the links to documents that were skipped after the text that links to them was written; the words stay. */
function withoutLinksTo(json: JSONContent, docIds: ReadonlySet<string>): JSONContent {
  const visit = (node: JSONContent): JSONContent => ({
    ...node,
    ...(node.marks ? { marks: node.marks.filter((mark) => {
      const href: unknown = mark.type === 'link' ? mark.attrs?.href : null;
      return !(typeof href === 'string' && href.startsWith('/d/') && docIds.has(href.slice(3).split('#')[0]!));
    }) } : {}),
    ...(node.content ? { content: node.content.map(visit) } : {}),
  });
  return visit(json);
}

async function runZipImport(
  req: WorkerImportRequest,
  outDir: string,
  staging: StagingBudget,
): Promise<WorkerImportPlan> {
  const maxDocBytes = req.maxDocBytes ?? COLLAB_LIMITS.docMaxBytes;
  const skipEntries = new Map((req.skipEntries ?? []).map((entry) => [entry.key, entry.reason]));
  // Only pages and pictures are unpacked: what the import leaves out anyway is never opened.
  const scanFiles: Parameters<typeof scanZipArchive>[2] = {
    reads: (key) => !skipEntries.has(key) && (pageKindOf(extname(key)) !== null || IMAGE_EXTENSIONS.has(extname(key))),
    entryMaxBytes: (key) => (PAGE_DOCX_EXTENSIONS.has(extname(key)) ? WORKER_IMPORT_LIMITS.maxDocxEntryBytes : undefined),
  };
  const outerScan = await scanZipArchive(req.inputPath, {
    ...NOTION_ZIP_BUDGET,
    outerCompressedBytes: req.compressedBytes,
  }, scanFiles);

  // Detect 1-level nested Notion wrapper ZIP (`Export-<uuid>.zip`)
  let activeZip = outerScan.zipfile;
  let activeEntries = outerScan.entries;
  let outerBytesForRatio = req.compressedBytes;

  const nonDirOuter = outerScan.entries.filter((e) => !e.isDir);
  if (nonDirOuter.length === 1 && nonDirOuter[0]!.canonicalKey.endsWith('.zip') && !nonDirOuter[0]!.problem) {
    const innerEntry = nonDirOuter[0]!;
    const innerTempPath = join(req.tempDir, 'nested-archive.zip');
    try {
      const innerMax = Math.min(WORKER_IMPORT_LIMITS.maxWrapperZipBytes, staging.remaining());
      const { actualBytes: extractedBytes } = await streamValidatedEntryToFile(outerScan.zipfile, innerEntry.entry, innerTempPath, {
        entryMaxBytes: innerMax,
        remainingTotalBytes: innerMax,
        maxCompressionRatio: NOTION_ZIP_BUDGET.maxCompressionRatio,
        outerCompressedBytes: req.compressedBytes,
        totalUncompressedSoFar: 0,
      });
      staging.consume(extractedBytes);
    } finally {
      try { outerScan.zipfile.close(); } catch { /* ignore */ }
    }
    const innerScan = await scanZipArchive(innerTempPath, {
      ...NOTION_ZIP_BUDGET,
      outerCompressedBytes: req.compressedBytes,
    }, scanFiles);
    activeZip = innerScan.zipfile;
    activeEntries = innerScan.entries;
    outerBytesForRatio = req.compressedBytes;
  }

  // One window for every file: each window of its own takes a few MB until it is collected.
  const html = openLockedHtmlWindow();
  try {
    const skippedCsvs: string[] = [];
    const skippedOtherFiles: string[] = [];
    const warnings: string[] = [];
    const skipped: SkippedImportFile[] = [];
    const notes: ImportFileNote[] = [];
    /** The refusal codes of files that should have become docs: the import's own code when they all agree and nothing is left. */
    const refusalCodes = new Map<string, { status: 400 | 413; type: typeof ZipSecurityError | typeof ImportParseError }>();
    const skipForError = (item: ScannedZipEntry, err: unknown) => {
      const { code, status } = err instanceof ZipSecurityError || err instanceof ImportParseError
        ? err
        : new ImportParseError(400, 'IMPORT_PARSE_FAILED', 'Could not parse the uploaded file');
      skipped.push(skippedFile(item.normalizedPath, skipReasonForCode(code)));
      refusalCodes.set(code, { status, type: err instanceof ZipSecurityError ? ZipSecurityError : ImportParseError });
    };

    type PageEntry = {
      entry: ScannedZipEntry;
      kind: PageKind;
      dir: string; // posix dir or ''
      stem: string; // filename without ext
      cleanName: string;
      notionId: string | null;
      docId: string;
    };

    const pageEntries: PageEntry[] = [];
    const imageEntryByCanonical = new Map<string, ScannedZipEntry>();
    const csvCanonicalSet = new Set<string>();

    for (const item of activeEntries) {
      if (item.isDir) continue;
      const ext = extname(item.normalizedPath).toLowerCase();
      const kind = pageKindOf(ext);
      const stopped = skipEntries.get(item.canonicalKey);
      if (kind) {
        const dir = posix.dirname(item.normalizedPath);
        const normDir = dir === '.' ? '' : dir;
        // First, since the second file of a name was never opened, whatever ended the first.
        if (item.problem) {
          skipForError(item, item.problem);
          continue;
        }
        if (stopped) {
          skipped.push(skippedFile(item.normalizedPath, stopped));
          refusalCodes.set('TOO_LARGE', { status: 413, type: ImportParseError });
          continue;
        }
        if (kind !== 'docx' && item.actualBytes > WORKER_IMPORT_LIMITS.maxPageEntryBytes) {
          skipForError(item, new ZipSecurityError(413, 'ARCHIVE_ENTRY_TOO_LARGE', 'An archive entry exceeds the size limit'));
          continue;
        }
        if (depthOf(normDir) > WORKER_IMPORT_LIMITS.maxNestingDepth) {
          skipped.push(skippedFile(item.normalizedPath, 'too_deep'));
          refusalCodes.set('NESTING_TOO_DEEP', { status: 400, type: ImportParseError });
          continue;
        }
        const base = posix.basename(item.normalizedPath);
        const stem = base.slice(0, -ext.length);
        const { clean, notionId } = stripNotionId(stem);
        pageEntries.push({
          entry: item,
          kind,
          dir: normDir,
          stem,
          cleanName: clean,
          notionId,
          docId: randomUUID(),
        });
      } else if (IMAGE_EXTENSIONS.has(ext)) {
        if (item.problem) skipped.push(skippedFile(item.normalizedPath, skipReasonForCode(item.problem.code)));
        else imageEntryByCanonical.set(item.canonicalKey, item);
      } else {
        skipped.push(skippedFile(item.normalizedPath, skipReasonForExtension(ext)));
        const list = ext === '.csv' ? skippedCsvs : skippedOtherFiles;
        if (ext === '.csv') csvCanonicalSet.add(item.canonicalKey);
        if (list.length < WORKER_IMPORT_LIMITS.maxSkippedReportItems) list.push(item.normalizedPath);
      }
    }

    /** Pictures already named in `skipped`. */
    const refusedPictures = new Set<string>();
    const refuseIfNothingLeft = (left: number) => {
      if (left > 0) return;
      for (const [key, item] of imageEntryByCanonical) {
        if (!refusedPictures.has(key)) skipped.push(skippedFile(item.normalizedPath, 'picture'));
      }
      const [refusal, another] = [...refusalCodes];
      if (!refusal || another) throw new ImportParseError(400, 'EMPTY_IMPORT', nothingImportedMessage(skipped));
      const [code, { status, type: Refusal }] = refusal;
      throw new Refusal(status, code, nothingImportedMessage(skipped));
    };
    refuseIfNothingLeft(pageEntries.length);
    if (pageEntries.length > WORKER_IMPORT_LIMITS.maxResultingDocuments) {
      throw new ImportParseError(
        413,
        'TOO_MANY_DOCUMENTS',
        `The zip holds ${pageEntries.length} documents. One import can add up to ${WORKER_IMPORT_LIMITS.maxResultingDocuments}, so split it into smaller zips. Nothing was imported.`,
      );
    }

    // Build path -> docId and unambiguous notionId -> docId maps for internal link rewriting.
    const pageByCanonicalPath = new Map<string, PageEntry>();
    const pageByDirAndStem = new Map<string, PageEntry>();
    const pagesByDirAndClean = new Map<string, PageEntry[]>();
    const notionIdCounts = new Map<string, number>();
    const pageByNotionId = new Map<string, PageEntry>();

    for (const page of pageEntries) {
      pageByCanonicalPath.set(page.entry.canonicalKey, page);
      const stemKey = (page.dir ? `${page.dir}/${page.stem}` : page.stem).toLowerCase();
      pageByDirAndStem.set(stemKey, page);
      const cleanKey = (page.dir ? `${page.dir}/${page.cleanName}` : page.cleanName).toLowerCase();
      pagesByDirAndClean.set(cleanKey, [...(pagesByDirAndClean.get(cleanKey) ?? []), page]);
      if (page.notionId) {
        notionIdCounts.set(page.notionId, (notionIdCounts.get(page.notionId) ?? 0) + 1);
      }
    }
    for (const page of pageEntries) {
      if (page.notionId && notionIdCounts.get(page.notionId) === 1) {
        pageByNotionId.set(page.notionId, page);
      }
    }

    // Sort pages shallowest directory first so parent documents always precede sub-pages.
    pageEntries.sort((a, b) => {
      const da = depthOf(a.dir);
      const db = depthOf(b.dir);
      if (da !== db) return da - db;
      return a.entry.normalizedPath.localeCompare(b.entry.normalizedPath);
    });

    // Resolve each directory path to either a parent document (if sibling page exists) or a folder.
    const folders: WorkerPreparedFolder[] = [];
    const folderKeyByDirCanonical = new Map<string, string>();
    const containerDocByDirCanonical = new Map<string, string>(); // for sub-directories nested under a document
    const failedDocIds = new Set<string>();
    const syntheticDocs: Array<{ id: string; parentDocId: string; title: string }> = [];

    const matchSiblingPage = (dirPath: string): PageEntry | null => {
      const lower = dirPath.toLowerCase();
      const exact = pageByDirAndStem.get(lower);
      if (exact && !failedDocIds.has(exact.docId)) return exact;
      const parent = posix.dirname(dirPath);
      const base = posix.basename(dirPath);
      const { clean } = stripNotionId(base);
      const cleanKey = (parent === '.' ? clean : `${parent}/${clean}`).toLowerCase();
      const matches = pagesByDirAndClean.get(cleanKey)?.filter((page) => !failedDocIds.has(page.docId));
      return matches && matches.length === 1 ? matches[0]! : null;
    };

    const ensureDirectoryPlacement = (dirPath: string): { parentDocId: string | null; folderKey: string | null } => {
      if (!dirPath) return { parentDocId: null, folderKey: null };
      const lower = dirPath.toLowerCase();
      const sibling = matchSiblingPage(dirPath);
      if (sibling) return { parentDocId: sibling.docId, folderKey: null };
      const existingFolderKey = folderKeyByDirCanonical.get(lower);
      if (existingFolderKey) return { parentDocId: null, folderKey: existingFolderKey };
      const existingContainerDoc = containerDocByDirCanonical.get(lower);
      if (existingContainerDoc) return { parentDocId: existingContainerDoc, folderKey: null };

      const parentDir = posix.dirname(dirPath);
      const parentPlacement = ensureDirectoryPlacement(parentDir === '.' ? '' : parentDir);
      const { clean } = stripNotionId(posix.basename(dirPath));
      const cleanFolderName = sanitizeDocumentTitle(clean, 'Folder').slice(0, WORKER_IMPORT_LIMITS.maxFolderNameChars);

      if (parentPlacement.parentDocId) {
        // Deft folders cannot sit inside a document; create a lightweight container sub-page.
        const containerId = randomUUID();
        containerDocByDirCanonical.set(lower, containerId);
        syntheticDocs.push({
          id: containerId,
          parentDocId: parentPlacement.parentDocId,
          title: cleanFolderName,
        });
        return { parentDocId: containerId, folderKey: null };
      }

      const folderKey = `folder-${folders.length + 1}`;
      folderKeyByDirCanonical.set(lower, folderKey);
      folders.push({
        key: folderKey,
        parentKey: parentPlacement.folderKey,
        name: cleanFolderName,
      });
      return { parentDocId: null, folderKey };
    };

    // Extract referenced images lazily (deduped per archive canonical path) and validate every page.
    const images = newImageStore();
    const usedPictures = new Set<string>();
    const imageTokenByCanonical = new Map<string, string>();
    let totalJsonBytes = 0;
    let droppedUnsafeCount = 0;
    let droppedRemoteImages = 0;
    let splitDocumentsCount = 0;
    const preparedDocs: WorkerPreparedDocument[] = [];
    let syntheticFlushed = new Set<string>();

    const extractImageIfValid = async (canonicalPath: string): Promise<string | null> => {
      const existing = imageTokenByCanonical.get(canonicalPath);
      if (existing) return existing;
      const entryItem = imageEntryByCanonical.get(canonicalPath);
      if (!entryItem) return null;
      if (refusedPictures.has(canonicalPath)) return null;
      const refuse = (reason: ImportSkipReason): null => {
        refusedPictures.add(canonicalPath);
        skipped.push(skippedFile(entryItem.normalizedPath, reason));
        return null;
      };
      if (images.list.length >= WORKER_IMPORT_LIMITS.maxImageCount) return refuse('picture_limit');
      if (entryItem.actualBytes > WORKER_IMPORT_LIMITS.maxImageBytes) return refuse('too_big');
      if (images.totalBytes + entryItem.actualBytes > WORKER_IMPORT_LIMITS.maxTotalImageBytes) return refuse('picture_limit');
      const rawBuf = await readValidatedEntryBuffer(activeZip, entryItem.entry, {
        entryMaxBytes: WORKER_IMPORT_LIMITS.maxImageBytes,
        remainingTotalBytes: NOTION_ZIP_BUDGET.maxTotalUncompressedBytes,
        maxCompressionRatio: NOTION_ZIP_BUDGET.maxCompressionRatio,
        outerCompressedBytes: outerBytesForRatio,
        totalUncompressedSoFar: 0,
      });
      const inspected = inspectRasterImage(basename(entryItem.normalizedPath), rawBuf);
      if (!inspected) return refuse('damaged');
      images.lastToken += 1;
      const token = `img${images.lastToken}`;
      const opaquePath = join(outDir, `${token}${inspected.extension}`);
      staging.consume(rawBuf.byteLength);
      await writeFile(opaquePath, rawBuf);
      images.totalBytes += rawBuf.byteLength;
      images.list.push({
        token,
        tempFilePath: opaquePath,
        filename: `${basename(entryItem.normalizedPath, extname(entryItem.normalizedPath)).replace(/[^\w.\-]/g, '_').slice(0, 100) || token}${inspected.extension}`,
        mimeType: inspected.mimeType,
        sizeBytes: rawBuf.byteLength,
        contentSha256: inspected.contentSha256,
      });
      imageTokenByCanonical.set(canonicalPath, token);
      return token;
    };

    // A Word file is unpacked to disk, read, and deleted before the next one.
    const docxTotal = { meter: { bytes: 0 }, maxBytes: WORKER_IMPORT_LIMITS.maxTotalDocxUnpackedBytes };
    const readDocxEntry = async (item: ScannedZipEntry): Promise<ConvertedDocx> => {
      const entryPath = join(req.tempDir, `entry-${randomUUID()}.docx`);
      if (item.actualBytes > staging.remaining()) {
        throw new ImportParseError(413, 'IMPORT_TOTAL_TOO_LARGE', 'The zip holds more than one import can unpack');
      }
      staging.consume(item.actualBytes);
      try {
        await streamValidatedEntryToFile(activeZip, item.entry, entryPath, {
          entryMaxBytes: item.actualBytes,
          remainingTotalBytes: item.actualBytes,
          maxCompressionRatio: NOTION_ZIP_BUDGET.maxCompressionRatio,
          totalUncompressedSoFar: 0,
        });
        return await convertDocx(entryPath, item.actualBytes, outDir, staging, images, { unpackTotal: docxTotal, window: html.window });
      } catch (err) {
        const left = docxTotal.maxBytes - docxTotal.meter.bytes;
        if (err instanceof ZipSecurityError && err.code === 'ARCHIVE_TOO_LARGE' && left < DOCX_ZIP_BUDGET.maxTotalUncompressedBytes) {
          throw new ImportParseError(413, 'IMPORT_TOTAL_TOO_LARGE', 'The zip holds more than one import can unpack');
        }
        throw err;
      } finally {
        await rm(entryPath, { force: true });
        staging.release(item.actualBytes);
      }
    };

    const convertPage = async (page: PageEntry): Promise<{ parts: ReturnType<typeof splitDocumentToFit>; pictures: string[] }> => {
      let parsedJson: JSONContent;
      let htmlTitle: string | null = null;
      let fromConfluence = false;
      let wordImageTokens: ReadonlyMap<string, string> = new Map();
      if (page.kind === 'docx') {
        const word = await readDocxEntry(page.entry);
        parsedJson = word.json;
        wordImageTokens = word.imageTokens;
        droppedUnsafeCount += word.dropped;
        const lost = lostInWords(word.lost, word.imageWarnings.length + word.unreadablePictures);
        if (lost) notes.push({ name: page.entry.normalizedPath, detail: lost });
      } else {
        const rawPageBuf = await readValidatedEntryBuffer(activeZip, page.entry.entry, {
          entryMaxBytes: WORKER_IMPORT_LIMITS.maxPageEntryBytes,
          remainingTotalBytes: NOTION_ZIP_BUDGET.maxTotalUncompressedBytes,
          maxCompressionRatio: NOTION_ZIP_BUDGET.maxCompressionRatio,
          outerCompressedBytes: outerBytesForRatio,
          totalUncompressedSoFar: 0,
        });
        const text = decodeTextStrict(rawPageBuf, page.kind === 'html');
        if (page.kind === 'md') {
          const mdRes = markdownToJsonForImport(text, { window: html.window });
          parsedJson = mdRes.json;
          droppedUnsafeCount += mdRes.dropped;
          if (mdRes.htmlBlocksTruncated) {
            warnings.push(`Some embedded HTML blocks in "${page.cleanName}" exceeded the limit and were omitted.`);
          }
        } else {
          const htmlRes = htmlToJsonForImport(text, html.window);
          parsedJson = htmlRes.json;
          htmlTitle = htmlRes.title;
          fromConfluence = CONFLUENCE_PAGE_STEM.test(page.stem) || CONFLUENCE_FOOTER.test(text);
          droppedUnsafeCount += htmlRes.dropped;
        }
      }

      // First pass over image nodes to pre-extract any referenced local ZIP images sequentially.
      const pendingLocalImages = new Map<string, string>(); // rawSrc -> token
      const collectImageSrcs = (node: JSONContent) => {
        if (node.type === 'image' && typeof node.attrs?.src === 'string') {
          const resolved = resolveRelativeZipPath(page.dir, node.attrs.src);
          if (resolved && imageEntryByCanonical.has(resolved.canonical)) {
            pendingLocalImages.set(node.attrs.src, resolved.canonical);
          }
        }
        node.content?.forEach(collectImageSrcs);
      };
      collectImageSrcs(parsedJson);

      const pictures: string[] = [];
      const resolvedTokenByRawSrc = new Map<string, string>();
      for (const [rawSrc, canonicalImgPath] of pendingLocalImages) {
        const token = await extractImageIfValid(canonicalImgPath);
        if (token) {
          resolvedTokenByRawSrc.set(rawSrc, token);
          pictures.push(canonicalImgPath);
        }
      }

      const sanitized = sanitizeImportedJson(parsedJson, {
        // A Word file's links have no path of their own in the zip.
        resolveInternalLink: page.kind === 'docx' ? undefined : (rawHref) => {
          const resolved = resolveRelativeZipPath(page.dir, rawHref);
          if (!resolved) return null;
          if (csvCanonicalSet.has(resolved.canonical)) return null;
          const exactTarget = pageByCanonicalPath.get(resolved.canonical);
          if (exactTarget) return `/d/${exactTarget.docId}${resolved.fragment ?? ''}`;
          // Fallback: check unambiguous Notion 32-hex ID in the link target filename
          const linkBase = posix.basename(resolved.canonical, extname(resolved.canonical));
          const { notionId } = stripNotionId(linkBase);
          if (notionId) {
            const byId = pageByNotionId.get(notionId);
            if (byId) return `/d/${byId.docId}${resolved.fragment ?? ''}`;
          }
          return null;
        },
        resolveImportImage: (rawSrc) => wordImageTokens.get(rawSrc) ?? resolvedTokenByRawSrc.get(rawSrc) ?? null,
        allowDeftFileRefs: false,
      });

      droppedUnsafeCount += sanitized.droppedUnsafeCount;
      droppedRemoteImages += sanitized.droppedRemoteImages;
      if (sanitized.truncated) {
        notes.push({ name: page.entry.normalizedPath, detail: 'Too long: the end was left out' });
      }

      // Named after its file. A Notion or Confluence page has its whole title inside, and a number in its file name.
      const titleInside = page.notionId || fromConfluence
        ? htmlTitle ?? sanitized.leadingH1
        : null;
      const finalTitle = sanitizeDocumentTitle(titleInside ?? page.cleanName, page.cleanName || 'Untitled');
      const bodyJson = sanitized.leadingH1 && sanitized.leadingH1.toLowerCase() === finalTitle.toLowerCase()
        ? dropDuplicateLeadingH1(sanitized.json, finalTitle)
        : sanitized.json;

      try {
        return { parts: splitDocumentToFit(bodyJson, finalTitle, maxDocBytes), pictures };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'ATOMIC_BLOCK_TOO_LARGE' || msg === 'SPLIT_PART_TOO_LARGE' || msg === 'TOO_MANY_SPLIT_PARTS') {
          throw new ImportParseError(413, 'TOO_LARGE', `Page "${finalTitle}" is too large to import`);
        }
        throw err;
      }
    };

    const keepMemoryLow = memoryKeeper();
    for (const page of pageEntries) {
      keepMemoryLow();
      parentPort?.postMessage({ readingEntry: page.entry.canonicalKey } satisfies WorkerProgress);
      let converted: Awaited<ReturnType<typeof convertPage>>;
      const picturesBefore = { count: images.list.length, bytes: images.totalBytes };
      try {
        converted = await convertPage(page);
      } catch (err) {
        if (isDiskFull(err) || isWholeImportLimit(err)) throw err;
        // The pictures it brought give back their share of the limits.
        const given = new Set<string>();
        for (const image of images.list.splice(picturesBefore.count)) {
          await rm(image.tempFilePath, { force: true });
          staging.release(image.sizeBytes);
          given.add(image.token);
        }
        images.totalBytes = picturesBefore.bytes;
        for (const [path, token] of imageTokenByCanonical) if (given.has(token)) imageTokenByCanonical.delete(path);
        failedDocIds.add(page.docId);
        skipForError(page.entry, err);
        continue;
      }
      const { parts, pictures } = converted;
      for (const picture of pictures) usedPictures.add(picture);
      const placement = ensureDirectoryPlacement(page.dir);
      // Emit any newly created synthetic container sub-pages before their children!
      for (const synth of syntheticDocs) {
        if (syntheticFlushed.has(synth.id)) continue;
        syntheticFlushed.add(synth.id);
        const emptyJsonText = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
        const jsonPath = join(outDir, `doc-${synth.id}.json`);
        staging.consume(Buffer.byteLength(emptyJsonText, 'utf8'));
        await writeFile(jsonPath, emptyJsonText, 'utf8');
        preparedDocs.push({
          id: synth.id,
          parentDocId: synth.parentDocId,
          folderKey: null,
          title: synth.title,
          jsonPath,
          sourceName: basename(req.filename),
          imageTokens: [],
          deftFileRefs: [],
          partIndex: 1,
          totalParts: 1,
        });
      }

      if (parts.length > 1) splitDocumentsCount += 1;

      for (let i = 0; i < parts.length; i += 1) {
        if (preparedDocs.length >= WORKER_IMPORT_LIMITS.maxResultingDocuments) {
          throw new ImportParseError(
            413,
            'TOO_MANY_DOCUMENTS',
            `Import exceeds the limit of ${WORKER_IMPORT_LIMITS.maxResultingDocuments} resulting documents`,
          );
        }
        const part = parts[i]!;
        const docId = i === 0 ? page.docId : randomUUID();
        const jsonText = storableJsonText(part.json);
        const jsonBytes = Buffer.byteLength(jsonText, 'utf8');
        totalJsonBytes += jsonBytes;
        if (totalJsonBytes > WORKER_IMPORT_LIMITS.maxTotalJsonBytes) {
          throw new ImportParseError(413, 'PAYLOAD_TOO_LARGE', 'Imported content exceeds the maximum size limit');
        }
        const jsonPath = join(outDir, `doc-${docId}.json`);
        staging.consume(jsonBytes);
        await writeFile(jsonPath, jsonText, 'utf8');
        const refs = collectPartImageRefs(part.json);
        preparedDocs.push({
          id: docId,
          parentDocId: i === 0 ? placement.parentDocId : page.docId,
          folderKey: i === 0 ? placement.folderKey : null,
          title: part.title,
          jsonPath,
          sourceName: basename(page.entry.normalizedPath),
          imageTokens: refs.imageTokens,
          deftFileRefs: [],
          partIndex: i + 1,
          totalParts: parts.length,
        });
      }
    }

    parentPort?.postMessage({ readingEntry: null } satisfies WorkerProgress);
    refuseIfNothingLeft(preparedDocs.length);

    // A page read before the one it links to was skipped still holds that link.
    if (failedDocIds.size > 0) {
      for (const doc of preparedDocs) {
        const written = await readFile(doc.jsonPath, 'utf8');
        if (![...failedDocIds].some((id) => written.includes(id))) continue;
        await writeFile(doc.jsonPath, JSON.stringify(withoutLinksTo(JSON.parse(written) as JSONContent, failedDocIds)), 'utf8');
      }
    }

    for (const [key, item] of imageEntryByCanonical) {
      if (!usedPictures.has(key) && !refusedPictures.has(key)) skipped.push(skippedFile(item.normalizedPath, 'picture'));
    }
    skipped.sort((a, b) => a.name.localeCompare(b.name));
    const skippedNames = new Set(skipped.map((file) => file.name));

    const containerFolderName = preparedDocs.length > 1 || folders.length > 0
      ? sanitizeDocumentTitle(titleFromFilename(req.filename), 'Import').slice(0, WORKER_IMPORT_LIMITS.maxFolderNameChars)
      : null;

    return {
      format: 'notion_zip',
      containerFolderName,
      folders,
      documents: preparedDocs,
      images: images.list,
      report: {
        format: 'notion_zip',
        skippedCsvs,
        skippedOtherFiles,
        skipped,
        notes: notes.filter((note) => !skippedNames.has(note.name)),
        droppedUnsafeCount,
        droppedRemoteImages,
        splitDocumentsCount,
        warnings,
      },
    };
  } finally {
    html.close();
    try { activeZip.close(); } catch { /* ignore */ }
  }
}

export async function executeImportWorkerTask(req: WorkerImportRequest): Promise<WorkerImportPlan> {
  const outDir = join(req.tempDir, 'out');
  await mkdir(outDir, { recursive: true });
  const format = await detectFormat(req.inputPath, req.filename, req.compressedBytes, req.formatHint);
  const defaultStagingCap = format === 'notion_zip' || format === 'docx'
    ? WORKER_IMPORT_LIMITS.maxArchiveStagingBytes
    : WORKER_IMPORT_LIMITS.maxTextStagingBytes;
  const staging = new StagingBudget(req.maxStagingBytes ?? defaultStagingCap);
  if (format === 'notion_zip') {
    return runZipImport(req, outDir, staging);
  }
  return runSingleFileImport(req, format, outDir, staging);
}

/** The kind of an error nobody expected and the line it came from. Not its message: that can hold words of the file. */
export function whereItFailed(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const { code } = err as { code?: unknown };
  // The message can have lines of its own, also some that look like this.
  const own = `${err.name}: ${err.message}`;
  const frames = err.stack?.startsWith(own) ? err.stack.slice(own.length) : '';
  const frame = /^\s+at (.+)$/m.exec(frames)?.[1];
  return [err.name, typeof code === 'string' ? code : '', frame ? `at ${frame}` : ''].filter(Boolean).join(' ');
}

// Entrypoint when spawned via `new Worker(new URL('./document-import-worker.ts', import.meta.url), ...)`
if (parentPort && workerData) {
  const req = workerData as WorkerImportRequest;
  void executeImportWorkerTask(req)
    .then((plan) => {
      parentPort!.postMessage({ ok: true, plan } satisfies WorkerResponse);
    })
    .catch((err: unknown) => {
      const errCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
      if (errCode === 'ENOSPC' || errCode === 'EDQUOT') {
        parentPort!.postMessage({
          ok: false,
          status: 413,
          code: 'WORKSPACE_STORAGE_FULL',
          message: 'Workspace storage is full',
        } satisfies WorkerResponse);
        return;
      }
      if (err instanceof ZipSecurityError || err instanceof ImportParseError) {
        parentPort!.postMessage({
          ok: false,
          status: err.status,
          code: err.code,
          message: err.message,
        } satisfies WorkerResponse);
        return;
      }
      console.error(`[document-import] a file could not be read: ${whereItFailed(err)}`);
      parentPort!.postMessage({
        ok: false,
        status: 400,
        code: 'IMPORT_PARSE_FAILED',
        message: 'Could not parse the uploaded file',
      } satisfies WorkerResponse);
    });
}
