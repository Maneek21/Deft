/** What Settings, Download your data shows (GET /api/member-exports). */
export const YOUR_DATA_PATH = '/api/member-exports';

export type YourDataFile = {
  id: string;
  status: 'waiting' | 'working' | 'ready' | 'failed' | 'deleted';
  /** Why it failed, for the person. */
  message: string | null;
  deleted_reason: string | null;
  size_bytes: number | null;
  expires_at: string | null;
};
export type YourData = {
  enabled: boolean;
  export: YourDataFile | null;
  /** When another can be asked for; null: now. */
  ask_again_at: string | null;
  not_included: string[];
};

export const isUnderWay = (data: YourData | undefined): boolean => data?.export?.status === 'waiting' || data?.export?.status === 'working';

/** When the page asks again, in ms: soon while a file is made, when a ready one ends, else never (0). */
export function askAgainIn(data: YourData | undefined, now = Date.now()): number {
  if (isUnderWay(data)) return 3000;
  const ends = data?.export?.status === 'ready' && data.export.expires_at ? Date.parse(data.export.expires_at) - now : null;
  return ends === null ? 0 : Math.min(Math.max(ends + 500, 3000), 60 * 60_000);
}

/** The one line that says how it is, for the page and for a screen reader. */
export function yourDataStatus(file: YourDataFile | null): { title: string; detail: string } | null {
  switch (file?.status) {
    case 'waiting': return { title: 'Waiting', detail: 'Files are made one at a time. Yours starts by itself. You can leave this page.' };
    case 'working': return { title: 'Making your file', detail: 'This can take a few minutes. You can leave this page. You get a notification when it is ready.' };
    case 'ready': return { title: 'Your file is ready', detail: '' };
    case 'failed': return { title: 'Your file was not made', detail: file.message ?? 'Something went wrong. Try again.' };
    case 'deleted': return {
      title: 'Your file was deleted',
      detail: file.deleted_reason === 'person' ? 'You deleted it.' : file.deleted_reason === 'expired' ? 'Files are kept for 48 hours.'
        : file.deleted_reason === 'room' ? 'You had downloaded it, and its space was needed for another file.' : 'It is no longer on the server.',
    };
    default: return null;
  }
}
