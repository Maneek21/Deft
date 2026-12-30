import { calmPausedBody } from './paused-notice';

/**
 * Files on their way to a task. Each belongs to the task it was chosen on: its
 * progress, its failure with Retry, the question about a large file and an
 * answer that comes late never reach another task opened in the meantime.
 */
export type TaskAttachment = {
  id: string; filename: string; mime_type: string; size_bytes: number; storage_key: string; created_at: string;
  /** Whether this person may remove it from the task, as the server says. */
  can_remove?: boolean;
  /** The safety check refused it: nobody can open it. */
  refused?: boolean;
};
export type UploadedFile = { id: string; name?: string; type?: string; size?: number; url?: string; created_at?: string; processing_status?: string };
export type TaskUpload = { file: File; status: 'uploading' | 'error'; progress: number; error?: string };
export type TaskUploadState = { upload: TaskUpload | null; largeFile: File | null };

/** Sends the file and reports back; the answer stops it. */
export type SendUpload = (taskId: string, file: File, on: {
  progress: (percent: number) => void;
  done: (uploaded: UploadedFile) => void;
  failed: (reason: string) => void;
}) => () => void;

const NOTHING: TaskUploadState = { upload: null, largeFile: null };

export function createTaskUploads({ send, onUploaded, onFailed, largeFileBytes }: {
  send: SendUpload;
  onUploaded: (taskId: string, attachment: TaskAttachment) => void;
  onFailed: (taskId: string, file: File, reason: string) => void;
  largeFileBytes: number;
}) {
  const states = new Map<string, TaskUploadState>();
  const going = new Set<() => void>();
  const listeners = new Set<() => void>();
  const of = (taskId: string) => states.get(taskId) ?? NOTHING;
  const set = (taskId: string, next: Partial<TaskUploadState>) => {
    states.set(taskId, { ...of(taskId), ...next });
    listeners.forEach((listener) => listener());
  };

  const upload = (taskId: string, file: File) => {
    let open = true;
    let stop = () => {};
    const finish = () => { open = false; going.delete(end); };
    const end = () => { finish(); stop(); };
    /** Two files may be on their way to one task: the newest is the one shown. */
    const shown = () => of(taskId).upload?.file === file;
    going.add(end);
    set(taskId, { upload: { file, status: 'uploading', progress: 0 } });
    stop = send(taskId, file, {
      progress: (percent) => { if (open && shown()) set(taskId, { upload: { file, status: 'uploading', progress: percent } }); },
      done: (uploaded) => {
        if (!open) return;
        finish();
        if (shown()) set(taskId, { upload: null });
        onUploaded(taskId, {
          id: uploaded.id,
          filename: uploaded.name || file.name,
          mime_type: uploaded.type || file.type,
          size_bytes: uploaded.size || file.size,
          storage_key: uploaded.url || uploaded.id,
          created_at: uploaded.created_at || new Date().toISOString(),
          can_remove: true, // their own file
          refused: uploaded.processing_status === 'blocked',
        });
      },
      failed: (reason) => {
        if (!open) return;
        finish();
        set(taskId, { upload: { file, status: 'error', progress: 0, error: reason } });
        onFailed(taskId, file, reason);
      },
    });
  };

  return {
    of,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** A large file is asked about before anything is sent. */
    start(taskId: string, file: File) {
      if (file.size > largeFileBytes) set(taskId, { largeFile: file });
      else upload(taskId, file);
    },
    confirmLarge(taskId: string) {
      const file = of(taskId).largeFile;
      if (!file) return;
      set(taskId, { largeFile: null });
      upload(taskId, file);
    },
    cancelLarge(taskId: string) { set(taskId, { largeFile: null }); },
    retry(taskId: string) {
      const failed = of(taskId).upload;
      if (failed?.status === 'error') upload(taskId, failed.file);
    },
    dismiss(taskId: string) { set(taskId, { upload: null }); },
    stopAll() { for (const end of [...going]) end(); },
  };
}

/** `fetch` does not report upload progress, so this is an XMLHttpRequest. */
export const sendTaskUpload: SendUpload = (taskId, file, on) => {
  const request = new XMLHttpRequest();
  const token = localStorage.getItem('deft-access-token');
  request.open('POST', `${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'}/api/upload?task_id=${taskId}`);
  if (token) request.setRequestHeader('Authorization', `Bearer ${token}`);
  request.upload.addEventListener('progress', (event) => {
    if (event.lengthComputable) on.progress(Math.round((event.loaded / event.total) * 100));
  });
  request.addEventListener('load', () => {
    let body: unknown = null;
    try { body = JSON.parse(request.responseText); } catch { /* not JSON: the status says it */ }
    if (request.status >= 200 && request.status < 300) {
      if (body && typeof body === 'object') on.done(body as UploadedFile);
      else on.failed('Bad server response');
      return;
    }
    // The server's reason when it gives one (a full workspace storage, a file too large), else the status.
    const calmed = calmPausedBody(request.status, body, 'POST');
    const reason = (calmed as { error?: unknown } | null)?.error;
    on.failed(typeof reason === 'string' && reason.trim() ? reason : `Upload failed (${request.status})`);
  });
  request.addEventListener('error', () => on.failed('Network error'));
  const form = new FormData();
  form.append('file', file);
  request.send(form);
  return () => request.abort();
};
