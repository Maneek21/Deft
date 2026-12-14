/**
 * One row of GET /api/tasks/:taskId/references. A message row carries the
 * message fields, a document row carries the document fields; the route sends
 * a document row only to someone who can open that document.
 */
export type TaskReference = {
  id: string;
  source_type: string;
  source_id: string;
  context: string | null;
  message_preview?: string | null;
  message_space_id?: string | null;
  space_name?: string | null;
  author_name: string | null;
  author_avatar: string | null;
  /** What kind of account wrote it: an agent is drawn as one. */
  author_kind?: string | null;
  created_at: string;
  document_title?: string | null;
  document_icon?: string | null;
  document_preview?: string | null;
  url?: string;
};

export type TaskReferenceRow =
  | { kind: 'document'; title: string; icon: string | null; preview: string | null; href: string }
  | { kind: 'message'; href: string | null }
  | { kind: 'other'; href: null };

/** How the task page shows a reference, and where it opens (null: nowhere). */
export function taskReferenceRow(ref: TaskReference): TaskReferenceRow {
  if (ref.source_type === 'document' && ref.url?.startsWith('/d/')) {
    return {
      kind: 'document',
      title: ref.document_title?.trim() || 'Untitled',
      icon: ref.document_icon || null,
      preview: ref.document_preview || null,
      href: ref.url,
    };
  }
  if (ref.source_type === 'message') {
    return {
      kind: 'message',
      href: ref.message_space_id ? `/chat?space=${ref.message_space_id}&message=${ref.source_id}` : null,
    };
  }
  return { kind: 'other', href: null };
}
