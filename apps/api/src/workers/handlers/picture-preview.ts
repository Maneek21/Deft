// Makes the preview of one picture (lib/picture-preview.ts). While another is
// being made the job steps aside, so previews hold two worker slots at most.
import { logId } from '../../lib/log-metadata.js';
import { makePicturePreview } from '../../lib/picture-preview.js';
import { RetryLaterJobError } from '../../lib/queues.js';
import { jobOrgId } from '../job-org.js';
import type { JobData } from '../types.js';

export async function handlePicturePreview(job: JobData): Promise<void> {
  const orgId = jobOrgId(job);
  const fileId: unknown = job.data?.file_id;
  if (!orgId || typeof fileId !== 'string' || !fileId) {
    console.warn(`[picture-preview] job ${logId(job.id)} names no file and workspace; skipping`);
    return;
  }
  if (await makePicturePreview(orgId, fileId, job.signal) === 'busy') throw new RetryLaterJobError('Another picture preview is being made', 1_000);
}
