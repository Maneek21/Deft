// Document export (Markdown and Word .docx) for Lane IMPEX.
//
// Security & privacy invariants (spec §5.5, §5.6 + design council):
// - Access: any caller with at least `view` on the document (members and guests
//   alike) may export. Access is checked before reading and re-checked right
//   before delivering bytes (including session validity when Bearer token is
//   supplied), so a concurrent revocation during a slow `.docx` build never
//   delivers data.
// - Current content ONLY: reads `currentDocumentJson` (live Yjs state or stored
//   `content_json`). Never exports `document_versions`, comments, suggestions,
//   or history-only attachments.
// - Images: single SQL query joining `document_attachments` + `files` using
//   `documentAttachmentReadableForPersonSql` AND `files.processing_status = 'ready'`,
//   then verifying `data.length === size_bytes`, `content_sha256`, and bounded
//   raster dimensions. Remote `https://` image URLs are never fetched server-side.
// - Dynamic embeds: `taskView` nodes resolve strictly through `queryTaskViewRows`
//   under the caller's own permissions with export-wide row/node budgets; linked
//   calendar events resolve through `liveHumanCalendarEventCondition` and
//   `visibleAttendeeNames` (preserving the all-day UTC date rule); `nativeMention`
//   nodes resolve in bounded chunks through `resolveNativeMentions`, rendering
//   unavailable targets generically with zero ID leakage.
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { documentAttachments, documentEventLinks, documents } from '@deft/db/documents';
import { events, files } from '@deft/db/schema';
import { embedLinkParagraph, embedPlainLink, jsonToMarkdown, jsonToText } from '@deft/doc-schema';
import {
  DEFAULT_TASK_VIEW_CONFIG,
  NativeMentionKindSchema,
  ResourceOpaqueIdSchema,
  TaskViewConfigV1Schema,
  nativeMentionKey,
  nativeMentionRef,
  type NativeMentionRef,
  type TaskViewConfigV1,
  type TaskViewRow,
} from '@deft/shared';
import { liveHumanCalendarEventCondition } from './calendar-event-visibility.js';
import { seriesDateOn } from './event-repeat.js';
import { db } from './db.js';
import { documentRoleFor } from './document-access.js';
import { documentAttachmentReadableForPersonSql } from './document-attachment-access.js';
import { IMAGE_PLACEHOLDER } from './document-images.js';
import { currentDocumentJson } from './document-versions.js';
import { DocumentRefusal } from './documents.js';
import { buildDocxBuffer, DocxExportTooLargeError, type DocxEmbeddedImage } from './document-export-docx.js';
import { localFileStore } from './file-store.js';
import { withImpexProcessingSlot } from './impex-admission.js';
import { contentDispositionAttachment, inspectRasterImage } from './impex-image.js';
import { eventAttendees, visibleAttendeeNames } from './meeting-notes.js';
import { resolveNativeMentions } from './native-mentions.js';
import { peopleViewer } from './people-visibility.js';
import { getOrgTimezone } from './task-dates.js';
import { queryTaskViewRows } from './task-views.js';

type JSONContent = Parameters<typeof jsonToText>[0];

export type ExportFormat = 'markdown' | 'docx';

/** Raised when the caller's session became invalid during an export. */
export class ExportSessionRevokedError extends Error {
  readonly code = 'INVALID_TOKEN' as const;
  readonly status = 401 as const;
  constructor() {
    super('Invalid or expired token');
    this.name = 'ExportSessionRevokedError';
  }
}

export type ExportedDocument = {
  format: ExportFormat;
  contentType: string;
  contentDisposition: string;
  body: Buffer;
};

export const EXPORT_LIMITS = {
  maxTaskViews: 20,
  maxTaskRowsPerView: 50,
  maxTotalTaskRows: 500,
  maxLinkedEvents: 10,
  maxDocxImages: 50,
  maxDocxSingleImageBytes: 10 * 1024 * 1024,
  maxDocxTotalImageBytes: 15 * 1024 * 1024,
  mentionResolveChunkSize: 50,
  maxGeneratedNodes: 25_000,
  maxGeneratedTextBytes: 5 * 1024 * 1024,
} as const;

class ExportPrepareBudget {
  private nodes = 0;
  private textBytes = 0;

  consume(nodeCount: number, textByteCount = 0): void {
    this.nodes += nodeCount;
    this.textBytes += textByteCount;
    if (this.nodes > EXPORT_LIMITS.maxGeneratedNodes || this.textBytes > EXPORT_LIMITS.maxGeneratedTextBytes) {
      throw new DocumentRefusal(413, 'EXPORT_TOO_LARGE', 'This document is too large to export.');
    }
  }
}

function measureTreeBudget(nodes: JSONContent[]): { nodes: number; textBytes: number } {
  let count = 0;
  let bytes = 0;
  const walk = (node: JSONContent) => {
    if (!node) return;
    count += 1;
    if (node.type === 'text' && typeof node.text === 'string') {
      bytes += Buffer.byteLength(node.text, 'utf8');
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  };
  for (const n of nodes) walk(n);
  return { nodes: count, textBytes: bytes };
}

const STATUS_LABELS: Record<string, string> = {
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  cancelled: 'Cancelled',
};

const PRIORITY_LABELS: Record<string, string> = {
  p0: 'Urgent',
  p1: 'High',
  p2: 'Medium',
  p3: 'Low',
};

const COLUMN_LABELS: Record<string, string> = {
  status: 'Status',
  assignee: 'Assignee',
  priority: 'Priority',
  due_date: 'Due date',
  project: 'Project',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const notFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');

function formatDatePart(date: Date, timeZone: string, allDay: boolean): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: allDay ? 'UTC' : timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    ...(allDay ? {} : { hour: '2-digit', minute: '2-digit', hour12: false }),
  }).formatToParts(date);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const monthIdx = Math.max(0, Math.min(11, Number(pick('month')) - 1));
  const dateStr = `${Number(pick('day'))} ${MONTHS[monthIdx]} ${pick('year')}`;
  if (allDay) return `${dateStr} (all day)`;
  const hour = pick('hour');
  const minute = pick('minute');
  return hour && minute ? `${dateStr}, ${hour}:${minute}` : dateStr;
}

function formatDueDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

/** Collect all unique valid nativeMention refs in the document tree. */
function collectMentionRefs(json: JSONContent): NativeMentionRef[] {
  const seen = new Map<string, NativeMentionRef>();
  const walk = (node: JSONContent) => {
    if (node.type === 'nativeMention') {
      const kind = NativeMentionKindSchema.safeParse(node.attrs?.kind);
      const id = ResourceOpaqueIdSchema.safeParse(node.attrs?.id);
      if (kind.success && id.success) {
        const ref = nativeMentionRef(kind.data, id.data);
        seen.set(nativeMentionKey(ref), ref);
      }
    }
    node.content?.forEach(walk);
  };
  walk(json);
  return [...seen.values()];
}

/** Resolve all mentions in bounded chunks for the exporting viewer. */
async function resolveMentionLabels(orgId: string, userId: string, json: JSONContent): Promise<Map<string, string>> {
  const refs = collectMentionRefs(json);
  const labels = new Map<string, string>();
  if (refs.length === 0) return labels;
  for (let i = 0; i < refs.length; i += EXPORT_LIMITS.mentionResolveChunkSize) {
    const chunk = refs.slice(i, i + EXPORT_LIMITS.mentionResolveChunkSize);
    const projections = await resolveNativeMentions({ orgId, userId }, chunk);
    for (const proj of projections) {
      const key = nativeMentionKey(proj.ref);
      if (proj.state === 'available' && proj.label) {
        const prefix = proj.ref.resource_type === 'person' ? '@' : '';
        labels.set(key, `${prefix}${proj.label}`);
      } else {
        labels.set(key, unavailableMentionLabel(proj.ref.resource_type));
      }
    }
  }
  return labels;
}

function unavailableMentionLabel(kind: string): string {
  switch (kind) {
    case 'person': return '@someone';
    case 'task': return 'Task';
    case 'document': return 'Document';
    case 'wiki_page': return 'Wiki page';
    default: return 'Reference';
  }
}

function resolveMentionNodeLabel(node: JSONContent, mentionLabels: ReadonlyMap<string, string>): string {
  const kind = NativeMentionKindSchema.safeParse(node.attrs?.kind);
  const id = ResourceOpaqueIdSchema.safeParse(node.attrs?.id);
  return kind.success && id.success
    ? (mentionLabels.get(nativeMentionKey(nativeMentionRef(kind.data, id.data))) ?? unavailableMentionLabel(kind.data))
    : 'Reference';
}

function headingResolvedText(node: JSONContent, mentionLabels: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  const walk = (n: JSONContent) => {
    if (!n) return;
    if (n.type === 'text' && typeof n.text === 'string') {
      parts.push(n.text);
      return;
    }
    if (n.type === 'nativeMention') {
      parts.push(resolveMentionNodeLabel(n, mentionLabels));
      return;
    }
    if (n.type === 'hardBreak') {
      parts.push(' ');
      return;
    }
    if (Array.isArray(n.content)) {
      for (const child of n.content) walk(child);
    }
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** Collect document headings in order with mentions resolved for `tableOfContents` snapshots. */
function collectHeadings(
  json: JSONContent,
  mentionLabels: ReadonlyMap<string, string>,
): Array<{ level: number; text: string }> {
  const headings: Array<{ level: number; text: string }> = [];
  const walk = (node: JSONContent) => {
    if (node.type === 'heading') {
      const text = headingResolvedText(node, mentionLabels);
      if (text) headings.push({ level: Number(node.attrs?.level) || 1, text });
    }
    node.content?.forEach(walk);
  };
  walk(json);
  return headings;
}

/** Build a standard TipTap `table` node representing a viewer-scoped task view snapshot. */
function taskViewSnapshotNodes(config: TaskViewConfigV1, rows: TaskViewRow[]): JSONContent[] {
  if (rows.length === 0) {
    return [
      {
        type: 'paragraph',
        content: [{ type: 'text', marks: [{ type: 'italic' }], text: 'Tasks snapshot: no visible tasks.' }],
      },
    ];
  }
  const columns = config.columns;
  const headers = ['Key', 'Task', ...columns.map((c) => COLUMN_LABELS[c] ?? c)];
  const makeCell = (type: 'tableHeader' | 'tableCell', text: string): JSONContent => {
    const clean = text.replace(/[\r\n]+/g, ' ').trim();
    return {
      type,
      content: [{ type: 'paragraph', content: clean ? [{ type: 'text', text: clean }] : [] }],
    };
  };
  const headerRow: JSONContent = {
    type: 'tableRow',
    content: headers.map((h) => makeCell('tableHeader', h)),
  };
  const bodyRows: JSONContent[] = rows.map((row) => {
    const cells: string[] = [row.key, row.title];
    for (const col of columns) {
      if (col === 'status') cells.push(STATUS_LABELS[row.status] ?? row.status);
      else if (col === 'assignee') cells.push(row.assignee ? row.assignee.name : row.assignee_hidden ? 'Assigned' : 'Unassigned');
      else if (col === 'priority') cells.push(PRIORITY_LABELS[row.priority] ?? row.priority);
      else if (col === 'due_date') cells.push(formatDueDate(row.due_date));
      else if (col === 'project') cells.push(row.project.name);
    }
    return {
      type: 'tableRow',
      content: cells.map((val) => makeCell('tableCell', val)),
    };
  });
  return [{ type: 'table', content: [headerRow, ...bodyRows] }];
}

/** Build a bullet list node for a `tableOfContents` snapshot. */
function tocSnapshotNodes(headings: Array<{ level: number; text: string }>): JSONContent[] {
  if (headings.length === 0) return [];
  return [
    {
      type: 'bulletList',
      content: headings.map((h) => ({
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: h.text }] }],
      })),
    },
  ];
}

/** Build readable meeting metadata snapshot nodes for linked calendar events visible to the viewer. */
async function linkedMeetingSnapshotNodes(
  orgId: string,
  userId: string,
  documentId: string,
  bodyHasAttendeesHeading: boolean,
): Promise<JSONContent[]> {
  const linked = await db.select({
    id: events.id,
    title: events.title,
    timestamp: events.timestamp,
    metadata: events.metadata,
    event_date: documentEventLinks.event_date,
  })
    .from(documentEventLinks)
    .innerJoin(events, and(eq(events.id, documentEventLinks.event_id), eq(events.org_id, documentEventLinks.org_id)))
    .where(and(
      eq(documentEventLinks.org_id, orgId),
      eq(documentEventLinks.document_id, documentId),
      liveHumanCalendarEventCondition(orgId, userId),
    ))
    .orderBy(desc(events.timestamp), asc(documentEventLinks.created_at), asc(events.id))
    .limit(EXPORT_LIMITS.maxLinkedEvents);

  if (linked.length === 0) return [];
  const timeZone = await getOrgTimezone(orgId);
  const viewer = await peopleViewer(orgId, userId);
  const items: JSONContent[] = [];
  for (const ev of linked) {
    const meta = ev.metadata as Record<string, unknown> | null;
    const allDay = meta?.allDay === true || meta?.all_day === true;
    // Notes of a repeating event are for one of its dates, also when that date was deleted since; when
    // the event no longer has it at all, only its day is known.
    const day = ev.event_date ? seriesDateOn(ev, ev.event_date, true) : null;
    const dateText = !ev.event_date || day ? formatDatePart(day?.start ?? ev.timestamp, timeZone, allDay)
      : formatDatePart(new Date(ev.event_date), 'UTC', true).replace(' (all day)', '');
    const evTitle = (ev.title ?? '').trim() || 'Meeting';
    const parts: JSONContent[] = [
      { type: 'text', marks: [{ type: 'bold' }], text: 'Meeting: ' },
      { type: 'text', text: `${evTitle} (${dateText})` },
    ];
    if (!bodyHasAttendeesHeading) {
      const names = await visibleAttendeeNames(db, viewer, eventAttendees(ev.metadata));
      if (names.length > 0) {
        parts.push({ type: 'text', text: ` — Attendees: ${names.join(', ')}` });
      }
    }
    items.push({ type: 'paragraph', content: parts });
  }
  return [{ type: 'blockquote', content: items }];
}

type ReadableAttachmentRow = {
  file_id: string;
  filename: string;
  storage_key: string;
  size_bytes: number;
  content_sha256: string | null;
};

/** Single query for all ready attachments of `documentId` readable by `userId` (Opus B5). */
export async function loadReadableDocumentAttachments(
  orgId: string,
  userId: string,
  documentId: string,
): Promise<Map<string, ReadableAttachmentRow>> {
  const link = {
    documentId: sql`${documentAttachments.document_id}`,
    inCurrent: sql`${documentAttachments.in_current}`,
    addedBy: sql`${documentAttachments.added_by}`,
  };
  const rows = await db.select({
    file_id: files.id,
    filename: files.filename,
    storage_key: files.storage_key,
    size_bytes: files.size_bytes,
    content_sha256: files.content_sha256,
  })
    .from(documentAttachments)
    .innerJoin(files, and(eq(files.id, documentAttachments.file_id), eq(files.org_id, documentAttachments.org_id)))
    .where(and(
      eq(documentAttachments.org_id, orgId),
      eq(documentAttachments.document_id, documentId),
      eq(files.processing_status, 'ready'),
      documentAttachmentReadableForPersonSql(userId, orgId, link),
    ));
  return new Map(rows.map((r) => [r.file_id, r]));
}

/**
 * Pure tree expansion & scrubbing helper used by `prepareExportJson` (and unit tests).
 * Enforces cumulative generated-node and text-byte limits BEFORE allocating TOC or
 * task-view snapshots so quadratic expansions (e.g. N headings x M TOC nodes) fail fast
 * with `413 EXPORT_TOO_LARGE` for both Markdown and Word exports.
 */
export async function expandExportJson(
  source: JSONContent,
  deps: {
    mentionLabels: ReadonlyMap<string, string>;
    meetingHeader: JSONContent[];
    readableFileIds: ReadonlySet<string>;
    resolveTaskView: (config: TaskViewConfigV1, maxLimit: number) => Promise<TaskViewRow[]>;
  },
): Promise<JSONContent> {
  const headings = collectHeadings(source, deps.mentionLabels);
  const tocProspectiveNodes = headings.length === 0 ? 1 : 1 + headings.length * 3;
  const tocProspectiveTextBytes = headings.reduce(
    (sum, h) => sum + Buffer.byteLength(h.text, 'utf8') + (h.level > 1 ? Math.min(3, h.level - 1) * 2 : 0),
    0,
  );

  const budget = new ExportPrepareBudget();
  const headerStats = measureTreeBudget(deps.meetingHeader);
  budget.consume(headerStats.nodes, headerStats.textBytes);

  let taskViewsEvaluated = 0;
  let totalTaskRows = 0;

  const transformNodes = async (nodes: JSONContent[] | undefined): Promise<JSONContent[]> => {
    if (!Array.isArray(nodes)) return [];
    const out: JSONContent[] = [];
    for (const node of nodes) {
      if (!node) continue;
      if (node.type === 'taskView') {
        if (taskViewsEvaluated >= EXPORT_LIMITS.maxTaskViews || totalTaskRows >= EXPORT_LIMITS.maxTotalTaskRows) {
          budget.consume(2, 48);
          out.push({
            type: 'paragraph',
            content: [{ type: 'text', marks: [{ type: 'italic' }], text: 'Tasks snapshot omitted (export limit reached).' }],
          });
          continue;
        }
        taskViewsEvaluated += 1;
        const parsed = TaskViewConfigV1Schema.safeParse(node.attrs?.config);
        const config: TaskViewConfigV1 = parsed.success ? parsed.data : DEFAULT_TASK_VIEW_CONFIG;
        const remaining = EXPORT_LIMITS.maxTotalTaskRows - totalTaskRows;
        const maxLimit = Math.min(EXPORT_LIMITS.maxTaskRowsPerView, remaining);
        const rows = await deps.resolveTaskView(config, maxLimit);
        totalTaskRows += rows.length;
        const colCount = Math.max(1, config.columns.length);
        const prospectiveTaskNodes = rows.length === 0 ? 2 : 1 + (rows.length + 1) * (1 + colCount * 3);
        budget.consume(prospectiveTaskNodes, 0);
        const snap = taskViewSnapshotNodes(config, rows);
        const snapTextBytes = measureTreeBudget(snap).textBytes;
        budget.consume(0, snapTextBytes);
        out.push(...snap);
        continue;
      }
      if (node.type === 'tableOfContents') {
        // Check cumulative budget BEFORE allocating TOC snapshot nodes.
        budget.consume(tocProspectiveNodes, tocProspectiveTextBytes);
        out.push(...tocSnapshotNodes(headings));
        continue;
      }
      if (node.type === 'nativeMention') {
        const label = resolveMentionNodeLabel(node, deps.mentionLabels);
        budget.consume(1, Buffer.byteLength(label, 'utf8'));
        out.push({ type: 'text', text: label });
        continue;
      }
      const embed = embedPlainLink(node);
      if (embed) {
        // A Figma, YouTube or Loom block is a plain link with its name in every file.
        budget.consume(2, Buffer.byteLength(embed.text, 'utf8'));
        out.push(embedLinkParagraph(node)!);
        continue;
      }
      if (node.type === 'image') {
        const fileId = typeof node.attrs?.fileId === 'string' && node.attrs.fileId ? node.attrs.fileId : null;
        if (fileId && !deps.readableFileIds.has(fileId)) {
          const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
          const placeholderText = alt ? `${IMAGE_PLACEHOLDER}: ${alt}` : IMAGE_PLACEHOLDER;
          budget.consume(2, Buffer.byteLength(placeholderText, 'utf8'));
          out.push({
            type: 'paragraph',
            content: [{ type: 'text', text: placeholderText }],
          });
          continue;
        }
        budget.consume(1, 0);
        out.push(node);
        continue;
      }
      const textBytes = node.type === 'text' && typeof node.text === 'string' ? Buffer.byteLength(node.text, 'utf8') : 0;
      budget.consume(1, textBytes);
      if (Array.isArray(node.content)) {
        out.push({ ...node, content: await transformNodes(node.content) });
      } else {
        out.push(node);
      }
    }
    return out;
  };

  const bodyNodes = await transformNodes(source.content);
  return {
    type: 'doc',
    content: [...deps.meetingHeader, ...bodyNodes],
  };
}

/**
 * Scrubs a document JSON tree for per-viewer export:
 * - Resolves `taskView` nodes into viewer-scoped tables (within export-wide budgets)
 * - Resolves `nativeMention` nodes into viewer-safe text (zero ID leaks)
 * - Resolves `tableOfContents` into a bullet list of headings (within export-wide budgets)
 * - Replaces any `image` whose `fileId` is not in `readableFileIds` with a placeholder
 */
async function prepareExportJson(
  orgId: string,
  userId: string,
  documentId: string,
  source: JSONContent,
  readableFileIds: ReadonlySet<string>,
): Promise<JSONContent> {
  const mentionLabels = await resolveMentionLabels(orgId, userId, source);
  const headings = collectHeadings(source, mentionLabels);
  const bodyHasAttendees = headings.some((h) => h.text.toLowerCase() === 'attendees');
  const meetingHeader = await linkedMeetingSnapshotNodes(orgId, userId, documentId, bodyHasAttendees);

  return expandExportJson(source, {
    mentionLabels,
    meetingHeader,
    readableFileIds,
    resolveTaskView: (config, maxLimit) => queryTaskViewRows(orgId, userId, config, { maxLimit }),
  });
}

/** Collect unique `fileId`s present in a scrubbed JSON tree, in document order. */
function referencedFileIds(json: JSONContent): string[] {
  const ids = new Set<string>();
  const walk = (node: JSONContent) => {
    const fileId = node.attrs?.fileId;
    if (node.type === 'image' && typeof fileId === 'string' && fileId) ids.add(fileId);
    node.content?.forEach(walk);
  };
  walk(json);
  return [...ids];
}

/**
 * Load and verify raster image bytes sequentially for `.docx` embedding,
 * enforcing size, SHA-256, raster header dimensions, and per-export budgets.
 */
async function loadDocxImages(
  fileIds: string[],
  readable: ReadonlyMap<string, ReadableAttachmentRow>,
  signal?: AbortSignal,
): Promise<Map<string, DocxEmbeddedImage>> {
  const embedded = new Map<string, DocxEmbeddedImage>();
  let totalBytes = 0;
  let count = 0;
  for (const fileId of fileIds) {
    if (count >= EXPORT_LIMITS.maxDocxImages) break;
    const row = readable.get(fileId);
    if (!row) continue;
    if (row.size_bytes <= 0 || row.size_bytes > EXPORT_LIMITS.maxDocxSingleImageBytes) continue;
    if (totalBytes + row.size_bytes > EXPORT_LIMITS.maxDocxTotalImageBytes) continue;
    let data: Buffer;
    try {
      data = await localFileStore.get(row.storage_key, {
        signal,
        maxBytes: EXPORT_LIMITS.maxDocxSingleImageBytes,
      });
    } catch {
      continue;
    }
    if (data.byteLength !== row.size_bytes) continue;
    if (row.content_sha256) {
      const actualSha = `sha256:${createHash('sha256').update(data).digest('hex')}`;
      if (actualSha !== row.content_sha256) continue;
    }
    const inspected = inspectRasterImage(row.filename, data);
    if (!inspected || !inspected.docxType) continue;
    embedded.set(fileId, {
      data,
      type: inspected.docxType,
      width: inspected.width,
      height: inspected.height,
    });
    totalBytes += data.byteLength;
    count += 1;
  }
  return embedded;
}

/** Escape Markdown table cell delimiters/newlines on exported task tables if needed. */
function normalizeMarkdownExport(title: string, bodyMarkdown: string): string {
  const cleanTitle = title.replace(/\s+/g, ' ').trim();
  const trimmedBody = bodyMarkdown.trim();
  const parts = [cleanTitle ? `# ${cleanTitle}` : '', trimmedBody].filter(Boolean);
  return `${parts.join('\n\n')}\n`;
}

export type ExportDocumentInput = {
  orgId: string;
  userId: string;
  documentId: string;
  format: ExportFormat;
  signal?: AbortSignal;
  /** Optional final-authority callback (e.g. `verifyWebAccess` session re-check) run right before returning bytes. */
  reverifySession?: () => Promise<boolean>;
};

/**
 * Exports a document's current content in Markdown or Word `.docx` format
 * for `userId` in `orgId`. Enforces access before and after export, current-only
 * content, viewer-scoped embeds/images, and shared admission budgets.
 */
export async function exportDocument(input: ExportDocumentInput): Promise<ExportedDocument> {
  const { orgId, userId, documentId, format, signal, reverifySession } = input;
  const roleBefore = await documentRoleFor(userId, orgId, documentId);
  if (!roleBefore) throw notFound();

  const [meta] = await db.select({ title: documents.title, kind: documents.kind })
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false)))
    .limit(1);
  if (!meta) throw notFound();
  if (meta.kind === 'spreadsheet') {
    throw new DocumentRefusal(
      400,
      'WRONG_DOCUMENT_KIND',
      'Spreadsheets cannot be exported as Word or Markdown. Use CSV export instead.',
    );
  }

  const runExport = async (): Promise<ExportedDocument> => {
    const currentJson = await currentDocumentJson(orgId, documentId);
    const readableAttachments = await loadReadableDocumentAttachments(orgId, userId, documentId);
    const prepared = await prepareExportJson(orgId, userId, documentId, currentJson, new Set(readableAttachments.keys()));

    let body: Buffer;
    let contentType: string;
    let ext: string;

    if (format === 'markdown') {
      try {
        body = Buffer.from(normalizeMarkdownExport(meta.title, jsonToMarkdown(prepared)), 'utf8');
      } catch (err) {
        if (err instanceof RangeError) throw new DocumentRefusal(413, 'EXPORT_TOO_LARGE', 'This document is too large to export.');
        throw err;
      }
      contentType = 'text/markdown; charset=utf-8';
      ext = '.md';
    } else {
      const fileIds = referencedFileIds(prepared);
      const docxImages = await loadDocxImages(fileIds, readableAttachments, signal);
      try {
        body = await buildDocxBuffer({
          title: meta.title,
          content: prepared,
          images: docxImages,
        });
      } catch (err) {
        if (err instanceof DocxExportTooLargeError) {
          throw new DocumentRefusal(413, 'EXPORT_TOO_LARGE', err.message);
        }
        throw err;
      }
      contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      ext = '.docx';
    }

    // Post-conversion final-authority re-check (Sol #2, Neon B4.2, M8 S-F1).
    if (reverifySession && !(await reverifySession())) {
      throw new ExportSessionRevokedError();
    }
    const roleAfter = await documentRoleFor(userId, orgId, documentId);
    if (!roleAfter) throw notFound();

    return {
      format,
      contentType,
      contentDisposition: contentDispositionAttachment(meta.title, ext),
      body,
    };
  };

  if (format === 'docx') {
    return withImpexProcessingSlot(2, runExport);
  }
  return runExport();
}
