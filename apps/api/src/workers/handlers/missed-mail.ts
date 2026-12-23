import { sendMissedMail } from '../../lib/missed-mail.js';
import type { JobHandler } from '../types.js';

/** One pass of the email about missed messages (lib/missed-mail.ts). Hosted workspaces only. */
export const handleMissedMail: JobHandler = async (job) => {
  await sendMissedMail(job.signal);
};
