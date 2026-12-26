/**
 * Names the files of a message box that nobody will be able to open, for as long as they are in it: before it is sent.
 * The answer to an upload says so (`processing_status`, api lib/attachment-processor.ts); the file is kept, and its download is refused.
 */
export function BlockedFiles({ files }: { files: ReadonlyArray<{ id: string; name: string }> }) {
  const blocked = files.filter((file) => (file as { processing_status?: string }).processing_status === 'blocked');
  if (blocked.length === 0) return null;
  return (
    <p role="alert" className="px-6 py-1.5 text-[13px]" style={{ color: 'var(--danger)' }}>
      {`Nobody will be able to open ${blocked.map((file) => `“${file.name}”`).join(', ')} here. ${blocked.length === 1 ? 'This kind of file is' : 'These kinds of files are'} blocked for safety.`}
    </p>
  );
}
