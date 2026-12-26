// The notices about a new Knowledge page that could not be written with it (lib/wiki-notices.ts). Its data is ids only.
import { z } from 'zod';
import { deliverNewWikiPageNotices } from '../../lib/wiki-notices.js';
import { jobOrgId } from '../job-org.js';
import type { JobData } from '../types.js';

const id = z.string().min(1).max(255);
const jobSchema = z.object({ orgId: id, actorId: id, pageId: id });

export async function handleWikiPageNotices(job: JobData): Promise<void> {
  const parsed = jobSchema.safeParse(job.data);
  if (!parsed.success || jobOrgId(job) !== parsed.data.orgId) return;
  await deliverNewWikiPageNotices(parsed.data);
}
