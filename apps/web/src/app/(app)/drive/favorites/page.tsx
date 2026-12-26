'use client';

// /drive/favorites: every document and file the caller starred and can still
// open, newest star first (Drive Home, Quick Access → Favourites).

import { useMemo } from 'react';
import { Star } from 'lucide-react';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { useDrives } from '@/components/drive/drive-sidebar';
import { useDriveFavorites } from '@/components/drive/drive-favorites';
import { HomeItemTable, HomeItemTableSkeleton, HomeLoadError, drivesById } from '@/components/drive/drive-home-list';
import { HOME_LIST_LIMIT } from '@/lib/drive-home';

export default function DriveFavoritesPage() {
  const favorites = useDriveFavorites();
  const { data } = useDrives();
  const drives = useMemo(() => drivesById(data?.drives), [data?.drives]);
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1120px] pt-4 md:px-4 md:pt-6">
        <PageHeader title="Favourites" note="Documents and files you starred. Only you see your stars." />
        <div className="flex flex-col gap-3 px-4 pb-8">
          {favorites.failed ? (
            <HomeLoadError text="Couldn’t load your favourites." onRetry={favorites.retry} />
          ) : !favorites.ready ? (
            <HomeItemTableSkeleton rows={6} />
          ) : favorites.items.length === 0 ? (
            <EmptyState icon={<Star size={20} strokeWidth={1.5} />} title="No favourites yet" description="Star a document or file to find it here quickly." />
          ) : (
            <HomeItemTable label="Favourites" items={favorites.items} drives={drives} favorites={favorites} />
          )}
          {favorites.full && <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Only the last {HOME_LIST_LIMIT} documents and the last {HOME_LIST_LIMIT} files you starred are listed.</p>}
          {favorites.filesFailed && <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Starred files couldn’t be loaded.</p>}
        </div>
      </div>
    </div>
  );
}
