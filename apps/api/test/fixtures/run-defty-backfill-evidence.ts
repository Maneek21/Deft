// Evidence only (#889): runs the startup backfill once, as the API does when
// it starts, and prints how many Defty rows it made as one JSON line.
import { backfillDeftyEmployeeRows } from '../../src/lib/ensure-defty-membership.js';
import { closeDb } from '../../src/lib/db.js';

try {
  const made = await backfillDeftyEmployeeRows();
  console.log(JSON.stringify({ made }));
} finally {
  await closeDb();
}
