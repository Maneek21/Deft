// Streaming ZIP security validator, Notion archive reader, and canonical `.docx`
// repackager using MIT-licensed `yauzl` + `fflate` (Lane IMPEX).
//
// Council findings addressed:
// - Sol #4 / Opus Med / Neon B2:
//   * Uses yauzl with `lazyEntries: true, autoClose: false, decodeStrings: true,
//     strictFileNames: true, validateEntrySizes: true` plus ACTUAL streamed-byte
//     counting and immediate stream destruction on cap/ratio breach.
//   * Rejects duplicate canonical paths (NFC + case-folded), path traversal
//     (`..`, leading `/`, backslashes, drive letters, NUL/control chars),
//     symlinks (UNIX mode 0o120000), and encrypted entries.
//   * Rejects UTF-16 BOM / NUL bytes and chunk-boundary-spanning `<!DOCTYPE` /
//     `<!ENTITY` on every `.xml` and `.rels` entry in `.docx`.
//   * Eliminates `yauzl` vs `mammoth`/`jszip` parser differentials by
//     repackaging ONLY validated allowlisted OOXML parts into a clean canonical
//     uncompressed ZIP buffer passed to `mammoth` (`externalFileAccess: false`).
//   * Enforces compound compression ratio across 1-level nested Notion wrapper
//     ZIPs against `outerZipBytes`.
import { open as fsOpen } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { zipSync } from 'fflate';
import yauzl, { type Entry, type ZipFile } from 'yauzl';

export class ZipSecurityError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ZipSecurityError';
  }
}

export type ZipBudget = {
  maxEntries: number;
  /** All entries, those left out without a word included (isIgnoredArchiveEntry): a zip made on a Mac has one beside each file. */
  maxAllEntries: number;
  maxTotalUncompressedBytes: number;
  maxEntryBytes: number;
  maxCompressionRatio: number;
  /** Higher per-entry allowance for a single nested wrapper `.zip` (e.g. Notion's `Export-<uuid>.zip`, up to 50 MB). */
  maxWrapperZipEntryBytes?: number;
  /** Reference compressed bytes for compound ratio checking (outer archive size for nested wrapper zips). */
  outerCompressedBytes?: number;
};

export const NOTION_ZIP_BUDGET: ZipBudget = {
  maxEntries: 1_000,
  maxAllEntries: 3_000,
  maxTotalUncompressedBytes: 150 * 1024 * 1024,
  maxEntryBytes: 10 * 1024 * 1024,
  maxCompressionRatio: 100,
};

export const DOCX_ZIP_BUDGET: ZipBudget = {
  maxEntries: 500,
  maxAllEntries: 1_500,
  maxTotalUncompressedBytes: 50 * 1024 * 1024,
  maxEntryBytes: 10 * 1024 * 1024,
  maxCompressionRatio: 100,
};

export const DOCX_LIMITS = {
  maxDocumentXmlBytes: 5 * 1024 * 1024,
  maxTotalXmlBytes: 10 * 1024 * 1024,
  maxTotalMediaBytes: 30 * 1024 * 1024,
  maxMediaCount: 50,
} as const;

const RATIO_CHECK_MIN_BYTES = 1 * 1024 * 1024;
const UNIX_SYMLINK_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;

export type UnpackMeter = { bytes: number };

/** Inspects file header magic bytes to distinguish ZIP, OLE encrypted Office, or other. */
export async function checkArchiveMagic(filePath: string): Promise<'zip' | 'ole' | 'other'> {
  const handle = await fsOpen(filePath, 'r');
  try {
    const buf = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buf, 0, 8, 0);
    if (bytesRead < 4) return 'other';
    if (
      (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)
      || (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x05 && buf[3] === 0x06)
      || (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x07 && buf[3] === 0x08)
    ) {
      return 'zip';
    }
    if (
      bytesRead >= 8
      && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0
      && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1
    ) {
      return 'ole';
    }
    return 'other';
  } finally {
    await handle.close();
  }
}

/** Returns true for macOS archive metadata entries that should be silently ignored. */
export function isIgnoredArchiveEntry(rawName: string): boolean {
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized === '__MACOSX' || normalized === '__MACOSX/' || normalized.startsWith('__MACOSX/')) return true;
  const parts = normalized.split('/');
  const last = parts[parts.length - 1] ?? '';
  return last === '.DS_Store' || last.startsWith('._');
}

/**
 * Validates and normalizes a ZIP entry path. Rejects path traversal, drive
 * letters, backslashes, leading slashes, NUL/control characters, and empty segments.
 */
export function validateZipEntryPath(rawName: string): { normalized: string; canonicalKey: string; isDir: boolean } {
  if (!rawName || rawName.length > 1024) {
    throw new ZipSecurityError(400, 'INVALID_ARCHIVE_PATH', 'Archive contains an invalid entry path');
  }
  if (/[\x00-\x1f\x7f\\]/.test(rawName)) {
    throw new ZipSecurityError(400, 'INVALID_ARCHIVE_PATH', 'Archive contains an unsafe entry path');
  }
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw new ZipSecurityError(400, 'PATH_TRAVERSAL', 'Archive contains an absolute path');
  }
  const isDir = rawName.endsWith('/');
  const trimmed = isDir ? rawName.slice(0, -1) : rawName;
  const nfc = trimmed.normalize('NFC');
  const segments = nfc.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ZipSecurityError(400, 'PATH_TRAVERSAL', 'Archive contains a path traversal segment');
    }
  }
  const normalized = segments.join('/');
  return {
    normalized,
    canonicalKey: normalized.toLowerCase(),
    isDir,
  };
}

function assertSafeEntryFlags(entry: Entry): void {
  if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
    throw new ZipSecurityError(400, 'ENCRYPTED_ARCHIVE', 'Encrypted archives are not supported');
  }
  const unixMode = (entry.externalFileAttributes >>> 16) & UNIX_SYMLINK_MASK;
  if (unixMode === UNIX_SYMLINK_MODE) {
    throw new ZipSecurityError(400, 'UNSAFE_ARCHIVE', 'Archives containing symbolic links are not supported');
  }
}

export function openZipFile(filePath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filePath,
      {
        lazyEntries: true,
        autoClose: false,
        decodeStrings: true,
        strictFileNames: true,
        validateEntrySizes: true,
      },
      (err, zipfile) => {
        if (err || !zipfile) {
          reject(new ZipSecurityError(400, 'INVALID_ARCHIVE', 'The file is not a valid ZIP archive'));
          return;
        }
        resolve(zipfile);
      },
    );
  });
}

/** Refuses an archive with more entries than `budget.maxAllEntries` before one is looked at. yauzl reads exactly `entryCount` entries. */
function assertEntryCount(zipfile: ZipFile, budget: ZipBudget): void {
  if (zipfile.entryCount <= budget.maxAllEntries) return;
  throw new ZipSecurityError(413, 'TOO_MANY_ENTRIES', `Archive exceeds the maximum of ${budget.maxAllEntries} entries, hidden files included`);
}

function openEntryStream(zipfile: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(new ZipSecurityError(400, 'INVALID_ARCHIVE', 'Could not read an entry from the archive'));
        return;
      }
      resolve(stream);
    });
  });
}

/**
 * Streams a single ZIP entry while enforcing actual-byte caps, total-archive
 * caps, compression-ratio caps, and optional chunk-safe XML DTD/UTF-16 checks.
 */
export async function streamValidatedEntry(
  zipfile: ZipFile,
  entry: Entry,
  opts: {
    entryMaxBytes: number;
    remainingTotalBytes: number;
    maxCompressionRatio: number;
    outerCompressedBytes?: number;
    totalUncompressedSoFar: number;
    checkXmlSafety?: boolean;
    onChunk?: (chunk: Buffer) => void;
    /** Counts every unpacked byte, also those of an entry that is refused halfway. */
    meter?: UnpackMeter;
  },
): Promise<{ actualBytes: number }> {
  // Fast pre-check on declared sizes before allocating stream.
  if (entry.uncompressedSize > opts.entryMaxBytes) {
    throw new ZipSecurityError(413, 'ARCHIVE_ENTRY_TOO_LARGE', 'An archive entry exceeds the size limit');
  }
  if (entry.uncompressedSize > opts.remainingTotalBytes) {
    throw new ZipSecurityError(413, 'ARCHIVE_TOO_LARGE', 'Archive uncompressed size exceeds the limit');
  }
  const stream = await openEntryStream(zipfile, entry);
  return new Promise((resolve, reject) => {
    let actualBytes = 0;
    let settled = false;
    let firstChunk = true;
    let xmlTail = '';
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      (stream as { destroy?: () => void }).destroy?.();
      reject(error);
    };
    stream.on('data', (rawChunk: Buffer | Uint8Array) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      actualBytes += chunk.byteLength;
      if (opts.meter) opts.meter.bytes += chunk.byteLength;
      if (actualBytes > opts.entryMaxBytes) {
        fail(new ZipSecurityError(413, 'ARCHIVE_ENTRY_TOO_LARGE', 'An archive entry exceeds the size limit'));
        return;
      }
      if (actualBytes > opts.remainingTotalBytes) {
        fail(new ZipSecurityError(413, 'ARCHIVE_TOO_LARGE', 'Archive uncompressed size exceeds the limit'));
        return;
      }
      if (actualBytes > RATIO_CHECK_MIN_BYTES) {
        const ratio = actualBytes / Math.max(entry.compressedSize, 1);
        if (ratio > opts.maxCompressionRatio) {
          fail(new ZipSecurityError(400, 'ZIP_BOMB_DETECTED', 'Archive failed compression ratio safety check'));
          return;
        }
      }
      const cumulative = opts.totalUncompressedSoFar + actualBytes;
      if (opts.outerCompressedBytes !== undefined && cumulative > RATIO_CHECK_MIN_BYTES) {
        const compoundRatio = cumulative / Math.max(opts.outerCompressedBytes, 1);
        if (compoundRatio > opts.maxCompressionRatio) {
          fail(new ZipSecurityError(400, 'ZIP_BOMB_DETECTED', 'Nested archive failed compound compression ratio safety check'));
          return;
        }
      }
      if (opts.checkXmlSafety) {
        if (firstChunk && chunk.byteLength >= 2) {
          firstChunk = false;
          // Reject UTF-16 / UTF-32 BOMs in XML parts so byte-level DTD scan cannot be bypassed.
          if (
            (chunk[0] === 0xff && chunk[1] === 0xfe)
            || (chunk[0] === 0xfe && chunk[1] === 0xff)
            || (chunk.byteLength >= 4 && chunk[0] === 0x00 && chunk[1] === 0x00 && chunk[2] === 0xfe && chunk[3] === 0xff)
          ) {
            fail(new ZipSecurityError(400, 'UNSAFE_XML', 'Non-UTF-8 XML encoding is not allowed'));
            return;
          }
        }
        if (chunk.includes(0x00)) {
          fail(new ZipSecurityError(400, 'UNSAFE_XML', 'XML part contains illegal NUL bytes'));
          return;
        }
        const text = xmlTail + chunk.toString('utf8');
        if (/<!\s*(?:doctype|entity)\b/i.test(text)) {
          fail(new ZipSecurityError(400, 'UNSAFE_XML', 'XML DTD and entity declarations are not allowed'));
          return;
        }
        xmlTail = text.slice(-32);
      }
      try {
        opts.onChunk?.(chunk);
      } catch (err) {
        const errCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
        if (errCode === 'ENOSPC' || errCode === 'EDQUOT') {
          fail(err as Error);
        } else {
          fail(err instanceof ZipSecurityError ? err : new ZipSecurityError(400, 'INVALID_ARCHIVE', 'Failed to read archive entry'));
        }
      }
    });
    stream.on('error', () => {
      fail(new ZipSecurityError(400, 'INVALID_ARCHIVE', 'Archive entry is corrupted'));
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ actualBytes });
    });
  });
}

/** Reads a single entry into a Buffer, obeying all streaming size and ratio guards. */
export async function readValidatedEntryBuffer(
  zipfile: ZipFile,
  entry: Entry,
  opts: {
    entryMaxBytes: number;
    remainingTotalBytes: number;
    maxCompressionRatio: number;
    outerCompressedBytes?: number;
    totalUncompressedSoFar: number;
    checkXmlSafety?: boolean;
    meter?: UnpackMeter;
  },
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const { actualBytes } = await streamValidatedEntry(zipfile, entry, {
    ...opts,
    onChunk: (chunk) => chunks.push(chunk),
  });
  return Buffer.concat(chunks, actualBytes);
}

/** Streams a single entry directly to a destination file path on disk (for opaque temp extraction). */
export async function streamValidatedEntryToFile(
  zipfile: ZipFile,
  entry: Entry,
  destPath: string,
  opts: {
    entryMaxBytes: number;
    remainingTotalBytes: number;
    maxCompressionRatio: number;
    outerCompressedBytes?: number;
    totalUncompressedSoFar: number;
  },
): Promise<{ actualBytes: number }> {
  const out = createWriteStream(destPath, { flags: 'wx' });
  let writeErr: Error | null = null;
  out.on('error', (err) => { writeErr = err; });
  try {
    const res = await streamValidatedEntry(zipfile, entry, {
      ...opts,
      onChunk: (chunk) => {
        if (writeErr) throw writeErr;
        out.write(chunk);
      },
    });
    await new Promise<void>((resolve, reject) => {
      if (writeErr) { reject(writeErr); return; }
      out.end(() => (writeErr ? reject(writeErr) : resolve()));
    });
    return res;
  } catch (err) {
    out.destroy();
    throw err;
  }
}

export type ScannedZipEntry = {
  normalizedPath: string;
  canonicalKey: string;
  isDir: boolean;
  entry: Entry;
  /** Bytes counted while unpacking; for an entry `lenient.reads` leaves out, the size its header declares. */
  actualBytes: number;
  /** Lenient scans only: why this entry can't be read. The rest of the archive still can. */
  problem?: ZipSecurityError;
};

/**
 * A scan that names the entries it can't read (`problem`) instead of refusing
 * the archive for them: a password, damage, an entry over its limit, a second
 * entry with the same name. Unsafe paths, symbolic links, and the caps on the
 * number of entries and on the total size still refuse the whole archive.
 */
export type LenientZipScan = {
  /** Entries this answers false for are listed and never unpacked. */
  reads: (canonicalKey: string) => boolean;
  /** An entry's own limit, where it differs from the budget's `maxEntryBytes`. */
  entryMaxBytes?: (canonicalKey: string) => number | undefined;
};

/**
 * Pass-1 zero-RAM security scan over a ZIP file: validates every entry path,
 * flags, duplicate canonical keys, entry count, actual streamed byte sizes,
 * and compression ratio without retaining entry contents in memory.
 * Keeps `zipfile` open so Pass 2 can open needed entries in O(1); caller MUST
 * call `zipfile.close()` in `finally`.
 */
export async function scanZipArchive(
  filePath: string,
  budget: ZipBudget,
  lenient?: LenientZipScan,
): Promise<{ zipfile: ZipFile; entries: ScannedZipEntry[]; totalUncompressedBytes: number }> {
  const magic = await checkArchiveMagic(filePath);
  if (magic === 'ole') {
    throw new ZipSecurityError(400, 'ENCRYPTED_ARCHIVE', 'Password-protected or legacy binary Office files are not supported');
  }
  if (magic !== 'zip') {
    throw new ZipSecurityError(400, 'INVALID_ARCHIVE', 'The file is not a valid ZIP archive');
  }

  const zipfile = await openZipFile(filePath);
  const entries: ScannedZipEntry[] = [];
  const seenKeys = new Set<string>();
  let totalUncompressedBytes = 0;
  /** What an entry refused halfway had unpacked: part of the size cap, not of the other entries' ratio. */
  let refusedBytes = 0;
  let wrapperZipUsed = false;

  try {
    assertEntryCount(zipfile, budget);
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      const done = (err?: unknown) => {
        if (finished) return;
        finished = true;
        if (err) reject(err);
        else resolve();
      };
      zipfile.on('error', (err) => {
        if (err instanceof ZipSecurityError) {
          done(err);
          return;
        }
        const msg = err instanceof Error ? err.message : '';
        if (/encrypt/i.test(msg)) {
          done(new ZipSecurityError(400, 'ENCRYPTED_ARCHIVE', 'Encrypted archives are not supported'));
          return;
        }
        if (/absolute path|relative path|\.\./i.test(msg)) {
          done(new ZipSecurityError(400, 'PATH_TRAVERSAL', 'Archive contains an unsafe entry path'));
          return;
        }
        done(new ZipSecurityError(400, 'INVALID_ARCHIVE', 'Malformed ZIP archive'));
      });
      zipfile.on('end', () => done());
      zipfile.on('entry', (entry: Entry) => {
        void (async () => {
          if (finished) return;
          if (isIgnoredArchiveEntry(entry.fileName)) {
            zipfile.readEntry();
            return;
          }
          if (entries.length >= budget.maxEntries) {
            done(new ZipSecurityError(413, 'TOO_MANY_ENTRIES', `Archive exceeds the maximum of ${budget.maxEntries} entries`));
            return;
          }
          let problem: ZipSecurityError | undefined;
          try {
            assertSafeEntryFlags(entry);
          } catch (err) {
            if (!lenient || !(err instanceof ZipSecurityError) || err.code !== 'ENCRYPTED_ARCHIVE') throw err;
            problem = err;
          }
          const { normalized, canonicalKey, isDir } = validateZipEntryPath(entry.fileName);
          if (seenKeys.has(canonicalKey)) {
            const duplicate = new ZipSecurityError(400, 'DUPLICATE_ARCHIVE_ENTRY', 'Archive contains colliding or duplicate entry names');
            if (!lenient) {
              done(duplicate);
              return;
            }
            problem ??= duplicate;
          }
          seenKeys.add(canonicalKey);
          if (lenient && (problem || (!isDir && !lenient.reads(canonicalKey)))) {
            entries.push({ normalizedPath: normalized, canonicalKey, isDir, entry, actualBytes: entry.uncompressedSize, ...(problem ? { problem } : {}) });
            zipfile.readEntry();
            return;
          }

          let actualBytes = 0;
          if (!isDir) {
            let entryLimit = budget.maxEntryBytes;
            if (budget.maxWrapperZipEntryBytes && !wrapperZipUsed && canonicalKey.endsWith('.zip')) {
              wrapperZipUsed = true;
              entryLimit = Math.max(budget.maxEntryBytes, budget.maxWrapperZipEntryBytes);
            }
            entryLimit = lenient?.entryMaxBytes?.(canonicalKey) ?? entryLimit;
            const meter: UnpackMeter = { bytes: 0 };
            try {
              const res = await streamValidatedEntry(zipfile, entry, {
                entryMaxBytes: entryLimit,
                remainingTotalBytes: budget.maxTotalUncompressedBytes - totalUncompressedBytes - refusedBytes,
                maxCompressionRatio: budget.maxCompressionRatio,
                outerCompressedBytes: budget.outerCompressedBytes,
                totalUncompressedSoFar: totalUncompressedBytes,
                meter,
              });
              actualBytes = res.actualBytes;
              totalUncompressedBytes += actualBytes;
            } catch (err) {
              if (!lenient || !(err instanceof ZipSecurityError) || err.code === 'ARCHIVE_TOO_LARGE') throw err;
              problem = err;
              refusedBytes += meter.bytes;
            }
          }
          entries.push({ normalizedPath: normalized, canonicalKey, isDir, entry, actualBytes, ...(problem ? { problem } : {}) });
          zipfile.readEntry();
        })().catch(done);
      });
      zipfile.readEntry();
    });
    return { zipfile, entries, totalUncompressedBytes };
  } catch (err) {
    try { zipfile.close(); } catch { /* ignore */ }
    throw err;
  }
}

/** What a Word file holds that a doc has no place for. */
export type DocxLosses = { comments: number; drawings: number; equations: number; headersOrFooters: number };

const countOf = (text: string, pattern: RegExp): number => {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
};

/** Counts the content the Word reader leaves out without a word, from the file's own parts. */
function docxLosses(parts: Record<string, Uint8Array>): DocxLosses {
  const lost: DocxLosses = { comments: 0, drawings: 0, equations: 0, headersOrFooters: 0 };
  for (const [name, bytes] of Object.entries(parts)) {
    const key = name.toLowerCase();
    if (key === 'word/comments.xml') {
      lost.comments = countOf(decodeXml(bytes), /<w:comment[\s>]/g);
    } else if (key === 'word/document.xml') {
      const xml = decodeXml(bytes);
      // A drawing that is not a plain picture: a shape, a group, a chart, SmartArt.
      for (const [tag] of xml.matchAll(/<a:graphicData\s[^>]{0,400}>/g)) {
        const uri = /\suri\s*=\s*["']([^"']*)["']/.exec(tag)?.[1];
        if (uri && !uri.endsWith('/picture')) lost.drawings += 1;
      }
      lost.drawings += countOf(xml, /<w:object[\s>]/g);
      lost.equations = countOf(xml, /<m:oMath[\s>]/g);
    } else if (/^word\/(?:header|footer)\d*\.xml$/.test(key)) {
      // A page number alone is not worth a line.
      const text = [...decodeXml(bytes).matchAll(/<w:t(?:\s[^>]*)?>([^<]*)/g)].map((m) => m[1]).join('');
      if (/\p{L}/u.test(text)) lost.headersOrFooters += 1;
    }
  }
  return lost;
}

const decodeXml = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');

/** Allowlisted OOXML part predicate for canonical `.docx` repackaging. */
function isAllowlistedDocxPart(canonicalKey: string): 'xml' | 'media' | null {
  if (canonicalKey === '[content_types].xml' || canonicalKey === '_rels/.rels') return 'xml';
  if (canonicalKey.startsWith('word/') && (canonicalKey.endsWith('.xml') || canonicalKey.endsWith('.rels'))) return 'xml';
  if (canonicalKey.startsWith('docprops/') && canonicalKey.endsWith('.xml')) return 'xml';
  if (canonicalKey.startsWith('word/media/')) return 'media';
  return null;
}

/**
 * Validates a `.docx` file with `yauzl`, checks every XML/RELS part for
 * UTF-16/NUL/DTD attacks, and builds a canonical, unambiguous ZIP buffer
 * containing ONLY validated allowlisted OOXML parts + capped media entries.
 * Eliminates `yauzl` vs `mammoth`/`jszip` parser differentials completely.
 */
export async function validateAndRepackageDocx(
  filePath: string,
  compressedFileBytes: number,
  /** Word files read one after another out of one archive share `total.maxBytes` of unpacked content. */
  { total }: { total?: { meter: UnpackMeter; maxBytes: number } } = {},
): Promise<{ canonicalBuffer: Buffer; skippedMacroOrExtraParts: number; lost: DocxLosses }> {
  const magic = await checkArchiveMagic(filePath);
  if (magic === 'ole') {
    throw new ZipSecurityError(400, 'ENCRYPTED_ARCHIVE', 'Password-protected or legacy binary .doc/.docx files are not supported');
  }
  if (magic !== 'zip') {
    throw new ZipSecurityError(400, 'INVALID_DOCX', 'The file is not a valid Word (.docx) document');
  }

  const zipfile = await openZipFile(filePath);
  const seenKeys = new Set<string>();
  const parts: Record<string, Uint8Array> = {};
  let entryCount = 0;
  let totalUncompressed = 0;
  let totalXmlBytes = 0;
  let totalMediaBytes = 0;
  let mediaCount = 0;
  let hasContentTypes = false;
  let hasDocumentXml = false;
  let skippedMacroOrExtraParts = 0;
  const remainingBytes = () => Math.min(
    DOCX_ZIP_BUDGET.maxTotalUncompressedBytes - totalUncompressed,
    total ? Math.max(0, total.maxBytes - total.meter.bytes) : Infinity,
  );

  try {
    assertEntryCount(zipfile, DOCX_ZIP_BUDGET);
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      const done = (err?: unknown) => {
        if (finished) return;
        finished = true;
        if (err) reject(err);
        else resolve();
      };
      zipfile.on('error', (err) => {
        if (err instanceof ZipSecurityError) {
          done(err);
          return;
        }
        const msg = err instanceof Error ? err.message : '';
        if (/encrypt/i.test(msg)) {
          done(new ZipSecurityError(400, 'ENCRYPTED_ARCHIVE', 'Password-protected Word documents are not supported'));
          return;
        }
        done(new ZipSecurityError(400, 'INVALID_DOCX', 'Malformed Word (.docx) file'));
      });
      zipfile.on('end', () => done());
      zipfile.on('entry', (entry: Entry) => {
        void (async () => {
          if (finished) return;
          if (isIgnoredArchiveEntry(entry.fileName)) {
            zipfile.readEntry();
            return;
          }
          entryCount += 1;
          if (entryCount > DOCX_ZIP_BUDGET.maxEntries) {
            done(new ZipSecurityError(413, 'TOO_MANY_ENTRIES', 'Word document exceeds the maximum number of archive entries'));
            return;
          }
          assertSafeEntryFlags(entry);
          const { normalized, canonicalKey, isDir } = validateZipEntryPath(entry.fileName);
          if (seenKeys.has(canonicalKey)) {
            done(new ZipSecurityError(400, 'DUPLICATE_ARCHIVE_ENTRY', 'Word document contains duplicate archive entries'));
            return;
          }
          seenKeys.add(canonicalKey);
          if (isDir) {
            zipfile.readEntry();
            return;
          }

          const kind = isAllowlistedDocxPart(canonicalKey);
          if (!kind) {
            // Still stream-validate non-allowlisted entries (e.g. macros/custom binaries) against zip bombs, then discard.
            skippedMacroOrExtraParts += 1;
            const res = await streamValidatedEntry(zipfile, entry, {
              entryMaxBytes: DOCX_ZIP_BUDGET.maxEntryBytes,
              remainingTotalBytes: remainingBytes(),
              maxCompressionRatio: DOCX_ZIP_BUDGET.maxCompressionRatio,
              outerCompressedBytes: compressedFileBytes,
              totalUncompressedSoFar: totalUncompressed,
                meter: total?.meter,
            });
            totalUncompressed += res.actualBytes;
            zipfile.readEntry();
            return;
          }

          if (kind === 'xml') {
            const perEntryMax = canonicalKey === 'word/document.xml'
              ? DOCX_LIMITS.maxDocumentXmlBytes
              : Math.min(DOCX_ZIP_BUDGET.maxEntryBytes, DOCX_LIMITS.maxTotalXmlBytes - totalXmlBytes);
            if (perEntryMax <= 0) {
              done(new ZipSecurityError(413, 'ARCHIVE_TOO_LARGE', 'Word document XML exceeds the size limit'));
              return;
            }
            const buf = await readValidatedEntryBuffer(zipfile, entry, {
              entryMaxBytes: perEntryMax,
              remainingTotalBytes: remainingBytes(),
              maxCompressionRatio: DOCX_ZIP_BUDGET.maxCompressionRatio,
              outerCompressedBytes: compressedFileBytes,
              totalUncompressedSoFar: totalUncompressed,
                meter: total?.meter,
              checkXmlSafety: true,
            });
            totalXmlBytes += buf.byteLength;
            totalUncompressed += buf.byteLength;
            if (totalXmlBytes > DOCX_LIMITS.maxTotalXmlBytes) {
              done(new ZipSecurityError(413, 'ARCHIVE_TOO_LARGE', 'Word document XML exceeds the size limit'));
              return;
            }
            if (canonicalKey === '[content_types].xml') hasContentTypes = true;
            if (canonicalKey === 'word/document.xml') hasDocumentXml = true;
            parts[normalized] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } else {
            // word/media/*
            if (mediaCount >= DOCX_LIMITS.maxMediaCount || totalMediaBytes >= DOCX_LIMITS.maxTotalMediaBytes) {
              // Validate against zip bombs and omit excess media (mammoth will skip missing image gracefully).
              const res = await streamValidatedEntry(zipfile, entry, {
                entryMaxBytes: DOCX_ZIP_BUDGET.maxEntryBytes,
                remainingTotalBytes: remainingBytes(),
                maxCompressionRatio: DOCX_ZIP_BUDGET.maxCompressionRatio,
                outerCompressedBytes: compressedFileBytes,
                totalUncompressedSoFar: totalUncompressed,
                meter: total?.meter,
              });
              totalUncompressed += res.actualBytes;
              skippedMacroOrExtraParts += 1;
              zipfile.readEntry();
              return;
            }
            const remainingMedia = DOCX_LIMITS.maxTotalMediaBytes - totalMediaBytes;
            const buf = await readValidatedEntryBuffer(zipfile, entry, {
              entryMaxBytes: Math.min(DOCX_ZIP_BUDGET.maxEntryBytes, remainingMedia),
              remainingTotalBytes: remainingBytes(),
              maxCompressionRatio: DOCX_ZIP_BUDGET.maxCompressionRatio,
              outerCompressedBytes: compressedFileBytes,
              totalUncompressedSoFar: totalUncompressed,
                meter: total?.meter,
            });
            totalMediaBytes += buf.byteLength;
            totalUncompressed += buf.byteLength;
            mediaCount += 1;
            parts[normalized] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          }
          zipfile.readEntry();
        })().catch(done);
      });
      zipfile.readEntry();
    });
  } finally {
    try { zipfile.close(); } catch { /* ignore */ }
  }

  if (!hasContentTypes || !hasDocumentXml) {
    throw new ZipSecurityError(400, 'INVALID_DOCX', 'The file is missing required Word (.docx) parts');
  }

  const lost = docxLosses(parts);
  const repackaged = zipSync(parts, { level: 0 });
  // The packed copy is all that is needed now, and the closed zip's listeners still hold this object.
  for (const name of Object.keys(parts)) delete parts[name];
  return {
    canonicalBuffer: Buffer.from(repackaged.buffer, repackaged.byteOffset, repackaged.byteLength),
    skippedMacroOrExtraParts,
    lost,
  };
}
