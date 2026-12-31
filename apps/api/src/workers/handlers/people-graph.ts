import { logId, logNumber } from '../../lib/log-metadata.js';
// Handler: people-graph — nightly People Graph processing for all orgs
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { orgs } from '@deft/db/schema';
import { runFullPeopleGraph } from '../../services/people-graph.js';

const PEOPLE_GRAPH_BUDGET_MS = 90_000;

export async function handlePeopleGraph(job: JobData): Promise<void> {
  console.log(`[people-graph] Running nightly People Graph build (job ${logId(job.id)})`);
  const deadlineMs = Date.now() + PEOPLE_GRAPH_BUDGET_MS;

  const allOrgs = await db.select({ id: orgs.id, name: orgs.name }).from(orgs);

  for (const org of allOrgs) {
    if (job.signal?.aborted) {
      throw job.signal.reason instanceof Error
        ? job.signal.reason
        : new Error('people-graph job aborted');
    }
    if (Date.now() >= deadlineMs) {
      console.warn(`[people-graph] Budget reached (${logNumber(PEOPLE_GRAPH_BUDGET_MS)}ms) — stopping before org ${logId(org.id)}`);
      break;
    }
    try {
      await runFullPeopleGraph(org.id, { signal: job.signal, deadlineMs });
    } catch (err) {
      if (job.signal?.aborted || (err instanceof Error && err.name === 'PeopleGraphStoppedError')) {
        if (job.signal?.aborted) throw err;
        console.warn(`[people-graph] Budget reached while processing org ${logId(org.id)}`);
        break;
      }
      console.error(`[people-graph] Error processing org "<redacted>" (${logId(org.id)}):`);
      // Continue to next org — don't let one failure block all others
    }
  }

  console.log(`[people-graph] Nightly build complete for ${logNumber(allOrgs.length)} org(s)`);
}
