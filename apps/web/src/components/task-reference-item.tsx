import Link from 'next/link';
import { FileText } from 'lucide-react';
import { PersonAvatar } from './person-avatar';
import { taskReferenceRow, type TaskReference } from '../lib/task-references';

/** One backlink on the task page: a document opens as a link, a message opens its chat via `onOpen`. */
export function TaskReferenceItem({ reference: ref, onOpen }: { reference: TaskReference; onOpen: (href: string) => void }) {
  const row = taskReferenceRow(ref);
  if (row.kind === 'document') {
    return (
      <Link href={row.href}
        className="flex items-start gap-2.5 px-3 py-2 rounded-lg bg-[var(--surface-container)] hover:bg-[var(--bg-hover)] transition-colors">
        <span className="mt-0.5 w-6 shrink-0 text-center text-[15px] leading-6 text-[var(--muted)]">
          {row.icon ?? <FileText size={16} className="inline" />}
        </span>
        <div className="flex-1 min-w-0">
          <span className="block text-[12px] font-medium truncate text-[var(--foreground)]">
            {row.title}
          </span>
          {row.preview && (
            <p className="text-[11px] truncate leading-[1.4] text-[var(--muted)]">
              {row.preview}
            </p>
          )}
        </div>
      </Link>
    );
  }
  if (row.kind === 'other') {
    return (
      <div className="px-3 py-2 rounded-lg text-[12px] bg-[var(--surface-container)] text-[var(--muted)]">
        {ref.author_name || 'Unknown'}
      </div>
    );
  }
  return (
    <div
      onClick={() => {
        if (row.href) onOpen(row.href);
      }}
      className="flex items-start gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
      style={{ background: 'var(--surface-container)' }}>
      <PersonAvatar name={ref.author_name} avatarUrl={ref.author_avatar} size={24} fontSize={9} className="mt-0.5" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-0.5">
          <span className="text-[12px] font-medium" style={{ color: 'var(--foreground)' }}>
            {ref.author_name || 'Unknown'}
          </span>
          {ref.space_name && (
            <span className="text-[10px] px-1.5 py-0.5 rounded"
              style={{ background: 'var(--surface-container-high)', color: 'var(--muted)' }}>
              #{ref.space_name}
            </span>
          )}
        </div>
        {ref.message_preview && (
          <p className="text-[11px] truncate" style={{ color: 'var(--muted)', lineHeight: '1.4' }}>
            {ref.message_preview}
          </p>
        )}
      </div>
    </div>
  );
}
