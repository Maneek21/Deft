// Three made-up import samples used to measure and compare the document-import
// worker: a short Markdown note, the same note as a minimal Word file, and a
// ~200 KB Markdown file made of repeated sections. Generated in code so the
// measurements and the parity tests need no binary fixtures.
import { strToU8, zipSync } from 'fflate';
import type { DetectedImportFormat } from '../lib/document-import-worker.js';

export type ImportWorkerSample = {
  name: 'small-md' | 'small-docx' | 'large-md';
  filename: string;
  formatHint: DetectedImportFormat;
  bytes: Buffer;
};

const TITLE = 'The Beacon release checkpoint';
const PARAGRAPH = 'The Beacon 2.0 canary is limited to 36 teams. Keep the rollback owner on call for the first 17 minutes. Review latency and delayed notifications before opening the next cohort.';
export const LARGE_MARKDOWN_BYTES = 204_800;

function smallMarkdown(): Buffer {
  return Buffer.from(`# ${TITLE}\n\n${PARAGRAPH}\n`, 'utf8');
}

function largeMarkdown(): Buffer {
  let text = `# ${TITLE}\n\n${PARAGRAPH}\n\n`;
  for (let i = 1; Buffer.byteLength(text, 'utf8') < LARGE_MARKDOWN_BYTES; i += 1) {
    text += `## Cohort review ${i}\n\n${PARAGRAPH}\n\n\n`;
  }
  // ASCII only, so cutting by characters cuts by bytes. End on a newline.
  return Buffer.from(`${text.slice(0, LARGE_MARKDOWN_BYTES - 1)}\n`, 'utf8');
}

function smallDocx(): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const contentTypes = `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const document = `${xml}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>${TITLE}</w:t></w:r></w:p><w:p><w:r><w:t>${PARAGRAPH}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`;
  // A fixed mtime keeps the archive bytes the same on every run.
  const mtime = new Date('2026-01-01T00:00:00Z');
  return Buffer.from(zipSync({
    '[Content_Types].xml': [strToU8(contentTypes), { mtime }],
    '_rels/.rels': [strToU8(rels), { mtime }],
    'word/document.xml': [strToU8(document), { mtime }],
  }, { level: 6 }));
}

export function importWorkerSamples(): ImportWorkerSample[] {
  return [
    { name: 'small-md', filename: 'checkpoint.md', formatHint: 'markdown', bytes: smallMarkdown() },
    { name: 'small-docx', filename: 'checkpoint.docx', formatHint: 'docx', bytes: smallDocx() },
    { name: 'large-md', filename: 'checkpoint-long.md', formatHint: 'markdown', bytes: largeMarkdown() },
  ];
}
