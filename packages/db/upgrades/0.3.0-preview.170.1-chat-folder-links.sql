-- A chat's folder: one folder of a drive linked to a chat, so the chat's
-- members hold a role on that folder and everything under it (its
-- subfolders, their documents and those documents' sub-pages), never on the
-- rest of the drive. Add-only: one table, its indexes and the principal
-- check trigger the drive and document grants already use.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- The grant is read by the one access check
-- (apps/api/src/lib/document-access-sql.ts): a frozen drive gives nothing
-- through it, a chat counts only while it is in the drive's workspace, and an
-- archived chat keeps granting its members, as a chat's drive membership.
-- It never grants full. A chat has at most one folder (the unique index
-- below); the application also refuses a folder for a chat that has a
-- linked drive, and a drive for a chat that has a folder.
--
-- Like drive_members and document_shares, a grant is removed by deleting the
-- row: unlinking, deleting the folder or deleting the drive. Deleting the
-- folder or drive row itself removes its links.
CREATE TABLE doc_folder_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  drive_id text NOT NULL,
  folder_id text NOT NULL,
  principal_type text NOT NULL CHECK (principal_type = 'space'),
  principal_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('edit', 'comment', 'view')),
  linked_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT doc_folder_links_drive_fk FOREIGN KEY (org_id, drive_id) REFERENCES drives (org_id, id) ON DELETE CASCADE,
  CONSTRAINT doc_folder_links_folder_fk FOREIGN KEY (org_id, drive_id, folder_id)
    REFERENCES doc_folders (org_id, drive_id, id) ON DELETE CASCADE
);

-- One folder per chat.
CREATE UNIQUE INDEX doc_folder_links_space_uidx ON doc_folder_links (org_id, principal_id);
-- The access check finds a drive's links (and their folders) by drive.
CREATE INDEX doc_folder_links_drive_folder_idx ON doc_folder_links (drive_id, folder_id);

-- The chat must be one of the row's workspace's spaces when it is written
-- (doc_principal_check, upgrade 0.3.0-preview.155). A role-only change
-- doesn't re-check, as for drive members and shares.
CREATE TRIGGER doc_folder_links_principal_check
  BEFORE INSERT OR UPDATE OF org_id, principal_type, principal_id ON doc_folder_links
  FOR EACH ROW EXECUTE FUNCTION doc_principal_check();
