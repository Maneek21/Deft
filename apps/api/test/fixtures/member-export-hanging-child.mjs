// Stands in for the process that makes a download: writes part of a file and never ends by itself.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

process.once('disconnect', () => process.exit(1));
process.once('message', async ({ folder, id }) => {
  await mkdir(join(folder, `${id}.tmp`), { recursive: true });
  await writeFile(join(folder, `${id}.zip.partial`), 'half');
});
setInterval(() => undefined, 1000);
