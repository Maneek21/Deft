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
        className="flex items-start gap-2.5 min-h-11 px-3 py-2 rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] transition-colors">
        <span className="mt-0.5 w-6 shrink-0 text-center text-[16px] leading-6 text-[var(--on-surface-variant)]">
          {row.icon ?? <FileText size={16} aria-hidden="true" className="inline" />}
        </span>
        <div className="flex-1 min-w-0">
          <span className="block text-[13px] leading-5 font-medium truncate text-[var(--on-surface)]">
            {row.title}
          </span>
          {row.preview && (
            <p className="text-[12px] truncate leading-4 text-[var(--outline)]">
              {row.preview}
            </p>
          )}
        </div>
      </Link>
    );
  }
  if (row.kind === 'other') {
    return (
      <div className="px-3 py-2 rounded-[var(--radius-md)] text-[13px] leading-5 text-[var(--outline)]">
        {ref.author_name || 'Unknown'}
      </div>
    );
  }
  return (
    <div
      onClick={() => {
        if (row.href) onOpen(row.href);
      }}
      className="flex items-start gap-2.5 min-h-11 px-3 py-2 rounded-[var(--radius-md)] cursor-pointer hover:bg-[var(--bg-hover)] transition-colors">
      <PersonAvatar name={ref.author_name} avatarUrl={ref.author_avatar} size={24} className="mt-0.5" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-0.5">
          <span className="min-w-0 truncate text-[13px] leading-5 font-medium text-[var(--on-surface)]">
            {ref.author_name || 'Unknown'}
          </span>
          {ref.space_name && (
            <span className="deft-chip min-w-0 truncate">
              #{ref.space_name}
            </span>
          )}
        </div>
        {ref.message_preview && (
          <p className="text-[12px] truncate leading-4 text-[var(--outline)]">
            {ref.message_preview}
          </p>
        )}
      </div>
    </div>
  );
}
