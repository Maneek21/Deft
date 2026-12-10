'use client';

// /f/<fileId>: one file in a drive (components/drive/drive-file-page.tsx).
// The Drive page's file rows and copied file links open here.
import { useParams } from 'next/navigation';
import { DriveFilePage } from '@/components/drive/drive-file-page';

export default function DriveFileRoute() {
  const { fileId } = useParams<{ fileId: string }>();
  return <DriveFilePage key={fileId} fileId={fileId} />;
}
