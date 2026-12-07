// The icon for a file in a drive, by what kind of file it is (lib/drive-files.ts driveFileCategory).

import type { JSX } from 'react';
import { File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileType, FileVideo, Presentation } from 'lucide-react';
import { driveFileCategory, type DriveFileCategory } from '@/lib/drive-files';

const ICONS: Record<DriveFileCategory, typeof File> = {
  image: FileImage, pdf: FileType, text: FileText, spreadsheet: FileSpreadsheet, document: FileText, presentation: Presentation,
  archive: FileArchive, audio: FileAudio, video: FileVideo, other: File,
};

export function DriveFileIcon({ name, mimeType, size = 15 }: { name: string; mimeType: string; size?: number }): JSX.Element {
  const Icon = ICONS[driveFileCategory({ name, mime_type: mimeType })];
  return <Icon size={size} strokeWidth={1.5} aria-hidden="true" />;
}
