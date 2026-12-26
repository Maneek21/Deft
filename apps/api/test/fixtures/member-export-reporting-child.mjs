// Stands in for the process that makes a download: writes down the settings it was given, prints something, and dies with code 7.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

process.once('message', async ({ folder }) => {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '..', 'member-export-settings.json'), JSON.stringify(process.env));
  console.log('words-of-a-person');
  console.error('words-of-a-person');
  process.exit(7);
});
