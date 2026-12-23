import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { files, orgMembers, taskAttachments, tasks } from '@deft/db/schema';
import { canAccessAttachmentTask } from './attachment-access.js';
import { db } from './db.js';
import { inDeletedProject } from './deleted-project.js';
import { notADriveFileSql } from './drive-file-guards.js';

type Actor = Readonly<{ id: string; org_id: string }>;

/** For a statement on `files`: the file is on no message, task or document, and is no drive file's version. */
export function unattachedFileSql(fileId: string, orgId: string): SQL {
  return and(
    isNull(files.message_id),
    isNull(files.task_id),
    sql`NOT EXISTS (
      SELECT 1 FROM message_attachments
      WHERE message_attachments.org_id = ${orgId}
        AND message_attachments.file_id = ${fileId}
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM task_attachments
      WHERE task_attachments.org_id = ${orgId}
        AND task_attachments.file_id = ${fileId}
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM document_attachments
      WHERE document_attachments.org_id = ${orgId}
        AND document_attachments.file_id = ${fileId}
    )`,
    // A drive file's version goes only through its drive's trash (lib/drive-files.ts).
    notADriveFileSql(files.id, files.org_id),
  )!;
}

/**
 * Whose files this person may remove from a task they can see and change:
 * a workspace owner's or admin's everyone's, anyone else's only the ones they
 * added. The role is read from org_members, never from the session.
 */
async function removesFilesOf(actor: Actor, reader: Pick<typeof db, 'select'> = db): Promise<'everyone' | 'own' | 'nobody'> {
  const [member] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.user_id, actor.id), eq(orgMembers.is_active, true)))
    .limit(1);
  if (!member) return 'nobody';
  return member.role === 'owner' || member.role === 'admin' ? 'everyone' : 'own';
}

/** Tells for each file of the task whether this person may remove it (removeTaskAttachment decides again). */
export async function taskAttachmentRemovalCheck(actor: Actor, taskId: string): Promise<(uploadedBy: string) => boolean> {
  if (!await canAccessAttachmentTask(taskId, actor.org_id, actor.id)
    || await inDeletedProject([taskId], actor.org_id, actor.id)) return () => false;
  const whose = await removesFilesOf(actor);
  return (uploadedBy) => whose === 'everyone' || (whose === 'own' && uploadedBy === actor.id);
}

/**
 * Takes a file off one task. Its row goes too when nothing else uses it: the
 * answer then holds the storage key, to delete after the commit. A file
 * somebody may not remove answers like one that is not on the task.
 */
export async function removeTaskAttachment(actor: Actor, taskId: string, fileId: string): Promise<
  { removed: false; missing: 'task' | 'file' } | { removed: true; projectId: string; storageKey: string | null }
> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select({ project_id: tasks.project_id }).from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, actor.org_id))).limit(1);
    if (!task || !await canAccessAttachmentTask(taskId, actor.org_id, actor.id, tx)) return { removed: false, missing: 'task' };
    const whose = await removesFilesOf(actor, tx);
    // The row lock holds back a new link to the file (its foreign key) until this is decided.
    const [file] = await tx.select({ uploaded_by: files.uploaded_by, task_id: files.task_id }).from(files)
      .where(and(eq(files.id, fileId), eq(files.org_id, actor.org_id))).for('update');
    if (!file || whose === 'nobody' || (whose === 'own' && file.uploaded_by !== actor.id)) return { removed: false, missing: 'file' };

    const links = await tx.delete(taskAttachments).where(and(
      eq(taskAttachments.org_id, actor.org_id), eq(taskAttachments.task_id, taskId), eq(taskAttachments.file_id, fileId),
    )).returning({ file_id: taskAttachments.file_id });
    // The legacy column grants the task's readers the file as well.
    if (file.task_id === taskId) await tx.update(files).set({ task_id: null }).where(and(eq(files.id, fileId), eq(files.org_id, actor.org_id)));
    else if (links.length === 0) return { removed: false, missing: 'file' };

    const [deleted] = await tx.delete(files).where(and(
      eq(files.id, fileId),
      eq(files.org_id, actor.org_id),
      unattachedFileSql(fileId, actor.org_id),
      sql`NOT EXISTS (SELECT 1 FROM note_files WHERE note_files.org_id = ${actor.org_id} AND note_files.file_id = ${fileId})`,
    )).returning({ storage_key: files.storage_key });
    return { removed: true, projectId: task.project_id, storageKey: deleted?.storage_key ?? null };
  });
}
