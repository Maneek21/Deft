import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, desc, ilike } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { canSeePerson, emailFor, peopleViewer, personVisibleSql, visiblePersonIds } from '../lib/people-visibility.js';
import { notes, noteFolders, noteVersions, noteShares, users, orgMembers } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { requireSpaceMembership } from '../lib/space-membership.js';
import { visibleNoteCondition } from '../lib/note-visibility.js';
import { toPlainText } from '../lib/plain-text.js';
import { createNativeNote } from '../lib/native-context-create.js';
import { syncNoteFiles } from '../lib/note-file-claims.js';
import { mentionsTaskKey } from '../lib/task-key.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';


async function enqueueNoteCrossReference(
  noteId: string,
  content: string,
  orgId: string,
  userId: string,
): Promise<void> {
  if (!content) return;
  const plain = toPlainText(content);
  if (!mentionsTaskKey(plain)) return;
  try {
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'cross-reference', {
      sourceType: 'note',
      sourceId: noteId,
      content,
      orgId,
      userId,
    });
  } catch (err) {
    console.error('Failed to enqueue note cross-reference job:');
  }
}

export const dailyNoteRoutes = new Hono();

const FOLDER_NOT_FOUND = { error: 'Folder not found', code: 'NOT_FOUND' } as const;

/**
 * True when `folderId` is a live folder owned by the caller in the caller's
 * active org. Another user's folder, the caller's own folder in a different
 * org and a missing id are all indistinguishable (S4-a/S4-b).
 */
async function ownsFolder(folderId: string, user: { id: string; org_id: string }): Promise<boolean> {
  const [folder] = await db.select({ id: noteFolders.id }).from(noteFolders)
    .where(and(
      eq(noteFolders.id, folderId),
      eq(noteFolders.org_id, user.org_id),
      eq(noteFolders.user_id, user.id),
      eq(noteFolders.is_deleted, false),
    ))
    .limit(1);
  return !!folder;
}

const visibilityEnum = z.enum(['private', 'org', 'space']).optional().default('private');

const createNoteSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  icon: z.string().nullable().optional(),
  folder_id: z.string().nullable().optional(),
  is_template: z.boolean().optional(),
  visibility: visibilityEnum,
  visibility_space_id: z.string().nullable().optional(),
});

const shareNoteSchema = z.object({
  user_id: z.string().min(1),
  permission: z.enum(['view']).optional().default('view'),
});

const updateNoteSchema = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  icon: z.string().nullable().optional(),
  is_pinned: z.boolean().optional(),
  folder_id: z.string().nullable().optional(),
  visibility: z.enum(['private', 'org', 'space']).optional(),
  visibility_space_id: z.string().nullable().optional(),
});

// ── Folder endpoints ──

// GET /folders — list all folders
dailyNoteRoutes.get('/folders', async (c) => {
  const user = c.get('user');
  const rows = await db.select().from(noteFolders)
    .where(and(eq(noteFolders.org_id, user.org_id), eq(noteFolders.user_id, user.id), eq(noteFolders.is_deleted, false)))
    .orderBy(noteFolders.sort_order, noteFolders.name);
  return c.json({ folders: rows });
});

// POST /folders — create folder
dailyNoteRoutes.post('/folders', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { name, icon, parent_folder_id } = body;
  if (!name) return c.json({ error: 'Name required', code: 'VALIDATION_ERROR' }, 400);
  // The value checked is the value written: only a string id is accepted.
  if (parent_folder_id && typeof parent_folder_id !== 'string') {
    return c.json({ error: 'parent_folder_id must be a string', code: 'VALIDATION_ERROR' }, 400);
  }
  if (parent_folder_id && !(await ownsFolder(parent_folder_id, user))) return c.json(FOLDER_NOT_FOUND, 404);

  const [folder] = await db.insert(noteFolders).values({
    org_id: user.org_id,
    user_id: user.id,
    name,
    icon: icon || null,
    parent_folder_id: parent_folder_id || null,
  }).returning();

  return c.json(folder, 201);
});

// PATCH /folders/:id — update folder
dailyNoteRoutes.patch('/folders/:id', async (c) => {
  const user = c.get('user');
  const folderId = c.req.param('id');
  const body = await c.req.json();

  const updates: Record<string, any> = {};
  if (body.name !== undefined) updates.name = body.name;
  if (body.icon !== undefined) updates.icon = body.icon;
  if (body.parent_folder_id !== undefined) {
    // A folder may only be nested under another live folder the caller owns in
    // this org; anything else answers exactly like a missing folder (S4-a).
    if (body.parent_folder_id !== null) {
      if (typeof body.parent_folder_id !== 'string' || body.parent_folder_id === '') {
        return c.json({ error: 'parent_folder_id must be a string or null', code: 'VALIDATION_ERROR' }, 400);
      }
      if (body.parent_folder_id === folderId) {
        return c.json({ error: 'A folder cannot be its own parent', code: 'VALIDATION_ERROR' }, 400);
      }
      if (!(await ownsFolder(body.parent_folder_id, user))) return c.json(FOLDER_NOT_FOUND, 404);
    }
    updates.parent_folder_id = body.parent_folder_id;
  }
  if (body.sort_order !== undefined) updates.sort_order = body.sort_order;

  if (Object.keys(updates).length === 0) {
    return c.json({ error: 'No fields to update', code: 'VALIDATION_ERROR' }, 400);
  }

  const [updated] = await db.update(noteFolders)
    .set(updates)
    .where(and(eq(noteFolders.id, folderId), eq(noteFolders.org_id, user.org_id), eq(noteFolders.user_id, user.id)))
    .returning();

  if (!updated) return c.json({ error: 'Folder not found', code: 'NOT_FOUND' }, 404);
  return c.json(updated);
});

// DELETE /folders/:id — soft delete folder
dailyNoteRoutes.delete('/folders/:id', async (c) => {
  const user = c.get('user');
  const folderId = c.req.param('id');

  await db.update(noteFolders)
    .set({ is_deleted: true })
    .where(and(eq(noteFolders.id, folderId), eq(noteFolders.org_id, user.org_id), eq(noteFolders.user_id, user.id)));

  // Child folders must not keep pointing at a deleted parent: move them to the top level.
  await db.update(noteFolders)
    .set({ parent_folder_id: null })
    .where(and(eq(noteFolders.parent_folder_id, folderId), eq(noteFolders.org_id, user.org_id), eq(noteFolders.user_id, user.id)));

  // Unset folder_id on notes in this folder
  await db.update(notes)
    .set({ folder_id: null })
    .where(and(eq(notes.folder_id, folderId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)));

  return c.json({ success: true });
});

// ── Templates ──

// GET /templates — list note templates
dailyNoteRoutes.get('/templates', async (c) => {
  const user = c.get('user');
  const rows = await db.select({
    id: notes.id,
    title: notes.title,
    content: notes.content,
    icon: notes.icon,
  }).from(notes)
    .where(and(
      eq(notes.org_id, user.org_id),
      eq(notes.is_template, true),
      eq(notes.is_deleted, false),
      visibleNoteCondition(user.id),
    ))
    .orderBy(notes.title);
  return c.json({ templates: rows });
});

// ── Note CRUD ──

// GET / — list all notes for user (own notes + org-visible notes)
dailyNoteRoutes.get('/', async (c) => {
  const user = c.get('user');
  const q = c.req.query('q');
  const folderId = c.req.query('folder_id');

  // Base conditions that always apply
  const baseConditions: any[] = [
    eq(notes.org_id, user.org_id),
    eq(notes.is_deleted, false),
    eq(notes.is_template, false),
  ];

  if (q) baseConditions.push(ilike(notes.title, `%${q}%`));
  if (folderId) baseConditions.push(eq(notes.folder_id, folderId));

  const rows = await db.select({
    id: notes.id,
    title: notes.title,
    content: notes.content,
    icon: notes.icon,
    is_pinned: notes.is_pinned,
    folder_id: notes.folder_id,
    visibility: notes.visibility,
    visibility_space_id: notes.visibility_space_id,
    user_id: notes.user_id,
    created_at: notes.created_at,
    updated_at: notes.updated_at,
  }).from(notes)
    .where(and(...baseConditions, visibleNoteCondition(user.id)))
    .orderBy(desc(notes.is_pinned), desc(notes.updated_at))
    .limit(100);

  return c.json(rows);
});

// POST / — create a new note (optionally from template)
dailyNoteRoutes.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  const parsed = createNoteSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const visibility = parsed.data.visibility;
  const visibilitySpaceId = parsed.data.visibility_space_id ?? null;

  if (visibility === 'org') {
    const membership = await getActiveOrgMembership(user.org_id, user.id);
    if (!membership || membership.role === 'guest') {
      return c.json({ error: 'Guests cannot create organization-wide notes', code: 'FORBIDDEN' }, 403);
    }
  }

  if (visibility === 'space') {
    if (!visibilitySpaceId) {
      return c.json({ error: 'visibility_space_id required for space-visible notes', code: 'VALIDATION_ERROR' }, 400);
    }
    const isMember = await requireSpaceMembership(visibilitySpaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
  }

  if (parsed.data.folder_id && !(await ownsFolder(parsed.data.folder_id, user))) {
    return c.json(FOLDER_NOT_FOUND, 404);
  }

  // One transaction: the note and the links to its images (note-file-claims.ts).
  const note = await db.transaction((tx) => createNativeNote(tx, user, {
    ...parsed.data,
    visibility,
    visibility_space_id: visibility === 'space' ? visibilitySpaceId : null,
  }));

  // Task 5.1 — scan note content for PREFIX-N task refs on create
  if (note && note.content) {
    await enqueueNoteCrossReference(note.id, note.content, user.org_id, user.id);
  }

  return c.json(note, 201);
});

// GET /:id — get a single note (own notes + org-visible notes)
dailyNoteRoutes.get('/:id', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');

  const [note] = await db.select().from(notes)
    .where(and(
      eq(notes.id, noteId),
      eq(notes.org_id, user.org_id),
      eq(notes.is_deleted, false),
      visibleNoteCondition(user.id),
    ))
    .limit(1);

  if (!note) {
    return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json(note);
});

// PATCH /:id — update a note
dailyNoteRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');
  const body = await c.req.json();
  const parsed = updateNoteSchema.safeParse(body);

  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', code: 'VALIDATION_ERROR' }, 400);
  }

  // Fetch full existing note (owner or org-visible for this org)
  const [full] = await db.select().from(notes)
    .where(and(
      eq(notes.id, noteId),
      eq(notes.org_id, user.org_id),
      eq(notes.is_deleted, false),
      visibleNoteCondition(user.id),
    ))
    .limit(1);

  if (!full) {
    return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);
  }

  // Only the note owner can modify a note
  if (full.user_id !== user.id) {
    return c.json({ error: 'Only the note owner can edit this note', code: 'FORBIDDEN' }, 403);
  }

  const updates: Record<string, any> = {};
  if (parsed.data.title !== undefined) updates.title = parsed.data.title;
  if (parsed.data.content !== undefined) updates.content = parsed.data.content;
  if (parsed.data.icon !== undefined) updates.icon = parsed.data.icon;
  if (parsed.data.is_pinned !== undefined) updates.is_pinned = parsed.data.is_pinned;
  if (parsed.data.folder_id !== undefined) {
    if (parsed.data.folder_id && !(await ownsFolder(parsed.data.folder_id, user))) return c.json(FOLDER_NOT_FOUND, 404);
    updates.folder_id = parsed.data.folder_id;
  }
  const nextVisibility = parsed.data.visibility ?? full.visibility;
  const nextVisibilitySpaceId = parsed.data.visibility_space_id !== undefined
    ? parsed.data.visibility_space_id
    : full.visibility_space_id;
  if (parsed.data.visibility === 'org') {
    const membership = await getActiveOrgMembership(user.org_id, user.id);
    if (!membership || membership.role === 'guest') {
      return c.json({ error: 'Guests cannot set note visibility to org', code: 'FORBIDDEN' }, 403);
    }
  }
  if (nextVisibility === 'space') {
    if (!nextVisibilitySpaceId) {
      return c.json({ error: 'visibility_space_id required for space-visible notes', code: 'VALIDATION_ERROR' }, 400);
    }
    const isMember = await requireSpaceMembership(nextVisibilitySpaceId, user.id, user.org_id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
  }
  if (parsed.data.visibility !== undefined) updates.visibility = parsed.data.visibility;
  if (parsed.data.visibility_space_id !== undefined || parsed.data.visibility !== undefined) {
    updates.visibility_space_id = nextVisibility === 'space' ? nextVisibilitySpaceId : null;
  }

  if (Object.keys(updates).length === 0) {
    return c.json(full);
  }

  // Snapshot version before content changes (max 1 per minute to avoid spam)
  if (parsed.data.content !== undefined && parsed.data.content !== full.content) {
    await db.insert(noteVersions).values({
      note_id: noteId,
      version: full.version,
      title: full.title,
      content: full.content,
      edited_by: user.id,
    }).onConflictDoNothing();
    updates.version = full.version + 1;
  }

  // One transaction: the save and the links to the images the saved content
  // shows (note-file-claims.ts).
  const updated = await db.transaction(async (tx) => {
    const [saved] = await tx.update(notes)
      .set(updates)
      .where(and(eq(notes.id, noteId), eq(notes.version, full.version)))
      .returning();
    if (saved && parsed.data.content !== undefined) await syncNoteFiles(tx, user, saved);
    return saved;
  });

  if (!updated) {
    return c.json({ error: 'Note was modified by another session. Please refresh and try again.', code: 'CONFLICT' }, 409);
  }

  // Task 5.1 — enqueue cross-reference scan whenever content changes
  if (updated && parsed.data.content !== undefined) {
    await enqueueNoteCrossReference(noteId, updated.content || '', user.org_id, user.id);
  }

  return c.json(updated);
});

// DELETE /:id — soft delete a note
dailyNoteRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');

  const [existing] = await db.select({ id: notes.id }).from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)))
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);
  }

  await db.update(notes)
    .set({ is_deleted: true })
    .where(eq(notes.id, noteId));

  return c.json({ success: true });
});

// ── Version History ──

// GET /:id/history — list versions
dailyNoteRoutes.get('/:id/history', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');

  const [note] = await db.select({ id: notes.id }).from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)))
    .limit(1);
  if (!note) return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);

  const versions = await db.select().from(noteVersions)
    .where(eq(noteVersions.note_id, noteId))
    .orderBy(desc(noteVersions.version));

  return c.json({ versions });
});

// ── Sharing ──

// GET /shared-with-me — notes shared with the current user (must be before /:id)
// Note: this is registered but route ordering means /:id/shares catches first for UUIDs

// GET /:id/shares — list who a note is shared with
dailyNoteRoutes.get('/:id/shares', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');

  const [note] = await db.select({ id: notes.id }).from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)))
    .limit(1);
  if (!note) return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);

  const shares = await db.select({
    id: noteShares.id,
    user_id: noteShares.shared_with_user_id,
    permission: noteShares.permission,
    user_name: users.name,
    user_email: users.email,
    created_at: noteShares.created_at,
  })
    .from(noteShares)
    .innerJoin(users, eq(noteShares.shared_with_user_id, users.id))
    // Only recipients who belong to this org are listed; a share row for a
    // stranger never exposes their name or email (S4-c).
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, users.id),
      eq(orgMembers.org_id, user.org_id),
      eq(orgMembers.is_active, true),
    ))
    .where(eq(noteShares.note_id, noteId));

  // A guest sees no email address but their own, and no name of someone they
  // no longer share a space with; the share itself stays listed so it can be
  // removed (lib/people-visibility.ts).
  const viewer = await peopleViewer(user.org_id, user.id);
  const visible = await visiblePersonIds(viewer);
  return c.json({ shares: shares.map((share) => ({
    ...share,
    user_name: canSeePerson(visible, share.user_id) ? share.user_name : null,
    user_email: emailFor(viewer, share.user_id, share.user_email),
  })) });
});

// POST /:id/shares — share note with a user
dailyNoteRoutes.post('/:id/shares', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');
  const parsedShare = shareNoteSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsedShare.success) return c.json({ error: 'user_id required', code: 'VALIDATION_ERROR' }, 400);
  const { user_id: targetUserId, permission } = parsedShare.data;

  const [note] = await db.select({ id: notes.id }).from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)))
    .limit(1);
  if (!note) return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);

  // The recipient must be an active member of the caller's active org. A user
  // from another org answers exactly like an unknown id (S4-c), and so does,
  // for a guest, someone they share no space with (lib/people-visibility.ts).
  const viewer = await peopleViewer(user.org_id, user.id);
  const [recipient] = await db.select({ id: orgMembers.user_id }).from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, user.org_id),
      eq(orgMembers.user_id, targetUserId),
      eq(orgMembers.is_active, true),
      personVisibleSql(viewer, orgMembers.user_id),
    ))
    .limit(1);
  if (!recipient) return c.json({ error: 'Member not found or inactive', code: 'MEMBER_NOT_FOUND' }, 404);

  const [share] = await db.insert(noteShares).values({
    note_id: noteId,
    shared_with_user_id: targetUserId,
    permission,
  }).onConflictDoNothing().returning();

  return c.json(share || { already_shared: true }, 201);
});

// DELETE /:id/shares/:userId — unshare note
dailyNoteRoutes.delete('/:id/shares/:userId', async (c) => {
  const user = c.get('user');
  const noteId = c.req.param('id');
  const targetUserId = c.req.param('userId');

  const [note] = await db.select({ id: notes.id }).from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.org_id, user.org_id), eq(notes.user_id, user.id)))
    .limit(1);
  if (!note) return c.json({ error: 'Note not found', code: 'NOT_FOUND' }, 404);

  await db.delete(noteShares)
    .where(and(eq(noteShares.note_id, noteId), eq(noteShares.shared_with_user_id, targetUserId)));

  return c.json({ success: true });
});
