'use client';

// Settings → Storage, owners and admins only: how much file storage is used,
// what can still be uploaded, and what takes the space. GET /api/storage
// answers sums only, so no name of a file, drive or person can show here. The
// key is scoped to the signed-in session and is null for anyone else, so a
// member or a guest makes no request, also on a direct visit.

import Link from 'next/link';
import useSWR from 'swr';
import { Callout } from '@/components/controls/callout';
import { fetchScopedJson } from '@/components/documents/document-keys';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatStorage, type HostedDisk, type StorageKind, type StorageUse } from '@/lib/storage-use';

const muted = { color: 'var(--on-surface-variant)' };

const KINDS: ReadonlyArray<{ kind: StorageKind; label: string; hint: string }> = [
  { kind: 'drive_files', label: 'Files in drives', hint: 'The newest version of each file.' },
  { kind: 'older_versions', label: 'Older versions', hint: 'Earlier versions of files in drives.' },
  { kind: 'trash', label: 'Trash', hint: 'Deleted files with all their versions, kept for 30 days.' },
  { kind: 'attachments', label: 'Files in chat, tasks and documents', hint: 'Counted once, even when attached in several places.' },
  { kind: 'clips', label: 'Clips', hint: 'Voice and video recordings.' },
  { kind: 'downloads', label: 'Downloads of your data', hint: 'Zip files people made of what they can see, kept for 48 hours.' },
];

function Amount({ bytes, label }: { bytes: number; label: string }) {
  return (
    <p className="min-w-0 text-[13px]" style={muted}>
      <span className="block text-[22px] font-semibold leading-7 tabular-nums" style={{ color: 'var(--on-surface)' }}>{formatStorage(bytes)}</span>
      {label}
    </p>
  );
}

function HostedUse({ disk }: { disk: HostedDisk }) {
  const percent = disk.warning === 'full' ? 100 : Math.min(100, Math.floor((disk.used_bytes / Math.max(1, disk.limit_bytes)) * 100));
  const fill = disk.warning === 'full' ? 'var(--danger)' : disk.warning === 'near' ? 'var(--warning)' : 'var(--accent-fill)';
  return (
    <>
      <div className="flex flex-wrap justify-between gap-x-6 gap-y-3">
        <Amount bytes={disk.used_bytes} label="used" />
        <Amount bytes={disk.remaining_bytes} label="can still be uploaded" />
      </div>
      <div role="meter" aria-label="File storage used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
        aria-valuetext={`${formatStorage(disk.used_bytes)} used, ${formatStorage(disk.remaining_bytes)} can still be uploaded`}
        className="mt-4 h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--surface-container-high)' }}>
        <div className="h-full rounded-full" style={{ width: `${percent}%`, background: fill }} />
      </div>
      <p className="mt-3 text-[13px] leading-5" style={muted}>At the end of the bar, new files are refused. Everything else keeps working.</p>
    </>
  );
}

function Use({ data }: { data: StorageUse }) {
  if (data.hosted && data.disk) return <HostedUse disk={data.disk} />;
  return (
    <>
      <div className="flex flex-wrap justify-between gap-x-6 gap-y-3">
        <Amount bytes={data.files_bytes} label="taken by files" />
        {!data.hosted && data.disk && <Amount bytes={data.disk.free_bytes} label="free on the disk" />}
      </div>
      {!data.disk && (
        <p className="mt-3 text-[13px] leading-5" style={muted}>
          The disk can’t be measured right now, so the {data.hosted ? 'space left' : 'free space'} is not shown.
        </p>
      )}
    </>
  );
}

function Storage({ data }: { data: StorageUse }) {
  const warning = data.hosted ? data.disk?.warning : null;
  const other = data.hosted && data.disk
    ? 'Everything else on the disk, such as custom emoji and files not attached yet, and copies of docs shared outside.'
    : 'Files not attached to anything yet, and copies of docs shared outside. Custom emoji and files of apps are not counted.';
  return (
    <div className="flex flex-col gap-4">
      {warning === 'near' && <Callout tone="warn">More than 80% of the file storage is used. When it is full, new files are refused.</Callout>}
      {warning === 'full' && <Callout tone="error">File storage is full. New files are refused until there is room.</Callout>}
      <section aria-label="Storage use" className="deft-soft-card p-5"><Use data={data} /></section>
      <section aria-labelledby="storage-kinds-heading" className="deft-soft-card p-5">
        <h2 id="storage-kinds-heading" className="deft-section-title" style={{ color: 'var(--on-surface)' }}>What takes the space</h2>
        {Object.values(data.kinds).every((bytes) => bytes === 0) ? (
          <p className="mt-2 text-[13px]" style={muted}>No files yet.</p>
        ) : (
          <>
            <dl className="mt-3 border-y border-[var(--ghost-border)]">
              {[...KINDS, { kind: 'other' as const, label: 'Other', hint: other }].map(({ kind, label, hint }, index) => (
                <div key={kind} className="flex items-start justify-between gap-4 py-3" style={index > 0 ? { borderTop: '1px solid var(--ghost-border)' } : undefined}>
                  <dt className="min-w-0 text-[14px]" style={{ color: 'var(--on-surface)' }}>
                    {label}
                    <span className="block text-[12px] leading-5" style={muted}>{hint}</span>
                  </dt>
                  <dd className="shrink-0 text-[14px] tabular-nums" style={{ color: 'var(--on-surface)' }}>{formatStorage(data.kinds[kind])}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 text-[12px] leading-5" style={muted}>Updated about once a minute.</p>
          </>
        )}
      </section>
      <section aria-labelledby="storage-room-heading" className="deft-soft-card p-5">
        <h2 id="storage-room-heading" className="deft-section-title" style={{ color: 'var(--on-surface)' }}>Make room</h2>
        <ul className="mt-3 flex flex-col gap-3 text-[13px] leading-5" style={muted}>
          <li>
            <strong className="block font-medium" style={{ color: 'var(--on-surface)' }}>Empty a drive’s trash</strong>
            Open the drive, choose Trash, then Delete forever. This needs full access to the drive.
          </li>
          <li>
            <strong className="block font-medium" style={{ color: 'var(--on-surface)' }}>Delete old versions</strong>
            A file’s older versions go when the file is deleted forever. To keep only the newest, download it, upload it as a new file, and delete the old one from the drive and its trash.
          </li>
        </ul>
        <Link href="/drive" className="deft-btn deft-btn-secondary mt-4">Open Drive</Link>
      </section>
    </div>
  );
}

export default function SettingsStoragePage() {
  const { user, sessionCacheScope } = useAuth();
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const use = useSWR<StorageUse>(isAdmin && sessionCacheScope ? sessionSWRKey(sessionCacheScope, '/api/storage') : null, fetchScopedJson);
  const data = isAdmin ? use.data : undefined;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Storage</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            How much space files take, and what is left.
          </p>
        </div>
        {user && !isAdmin ? (
          <p className="deft-soft-card p-5 text-[13px]" style={muted}>Only workspace owners and admins can see this page.</p>
        ) : data ? (
          <Storage data={data} />
        ) : use.error ? (
          <div role="alert" className="deft-soft-card flex flex-wrap items-center gap-3 p-5 text-[13px]" style={muted}>
            <span>Couldn’t load the storage use.</span>
            <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { void use.mutate(); }}>Try again</button>
          </div>
        ) : (
          <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
            <div className="skeleton h-32 rounded-xl" />
            <div className="skeleton h-80 rounded-xl" />
          </div>
        )}
      </div>
    </div>
  );
}
