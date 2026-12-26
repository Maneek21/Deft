'use client';

// /drive/shared ("Shared with me"): documents shared with the caller, or with
// a chat they are in, from drives they aren't in (GET /api/documents/shared).
// A share that is removed takes the document off this list at once; a
// document in a drive they can open is in that drive instead.

import { useMemo } from 'react';
import useSWR from 'swr';
import { Users } from 'lucide-react';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { useDrives } from '@/components/drive/drive-sidebar';
import { useDriveFavorites } from '@/components/drive/drive-favorites';
import { HomeItemTable, HomeItemTableSkeleton, HomeLoadError, drivesById } from '@/components/drive/drive-home-list';
import { fetchJson } from '@/lib/drive-actions';
import { HOME_LIST_LIMIT, SHARED_DOCUMENTS_KEY, documentItem, type HomeDocumentDto } from '@/lib/drive-home';

export default function DriveSharedPage() {
  const shared = useSWR<{ documents: HomeDocumentDto[] }>(SHARED_DOCUMENTS_KEY, fetchJson, { revalidateOnFocus: true });
  const favorites = useDriveFavorites();
  const { data } = useDrives();
  const drives = useMemo(() => drivesById(data?.drives), [data?.drives]);
  const items = useMemo(() => (shared.data?.documents ?? []).map(documentItem), [shared.data]);
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1120px] pt-4 md:px-4 md:pt-6">
        <PageHeader title="Shared with me" note="Documents people shared with you, or with a chat you’re in, from drives you aren’t in." />
        <div className="flex flex-col gap-3 px-4 pb-8">
          {shared.data === undefined && shared.error !== undefined ? (
            <HomeLoadError text="Couldn’t load what’s shared with you." onRetry={() => { void shared.mutate(); }} />
          ) : shared.data === undefined ? (
            <HomeItemTableSkeleton rows={6} />
          ) : items.length === 0 ? (
            <EmptyState icon={<Users size={20} strokeWidth={1.5} />} title="Nothing shared with you"
              description="Ask a teammate to share a document with you, and it shows up here." />
          ) : (
            <HomeItemTable label="Shared with me" items={items} drives={drives} favorites={favorites} />
          )}
          {items.length >= HOME_LIST_LIMIT && <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Only the {HOME_LIST_LIMIT} documents edited last are listed.</p>}
        </div>
      </div>
    </div>
  );
}
