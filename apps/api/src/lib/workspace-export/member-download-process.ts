/** Where the process that makes a person's download starts (lib/member-exports.ts starts it). */
import { makeDownload, type DownloadRequest } from './member-download.js';

// Nobody but the server reads what is written here.
process.umask(0o077);
// The server is gone: nobody waits for this any more.
process.once('disconnect', () => process.exit(1));
process.once('message', (request) => {
  void makeDownload(request as DownloadRequest, process.env.DATABASE_URL ?? '').then((answer) => {
    process.send!(answer, () => process.exit(0));
  });
});
