-- Files in drives: a file uploaded into a drive or one of its folders, and
-- each version of it. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- A drive file has no access of its own: who may read or change it is its
-- drive's role (lib/document-access.ts), as folders carry none. The bytes of
-- every version are an ordinary `files` row on the uploads volume, never
-- staged and never on a message, task or document (lib/attachment-access.ts
-- decides such a file by its drive alone).

-- A file in a drive: at the drive root, or in a folder of the same drive.
-- `current_file_id` is the files row of its newest version; `version_count`
-- how many versions it has. A deleted file sits in its drive's trash
-- (`deleted_at`) until it is restored or deleted for good.
CREATE TABLE drive_files (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  drive_id text NOT NULL,
  folder_id text,
  name text NOT NULL,
  current_file_id text NOT NULL,
  version_count integer NOT NULL DEFAULT 1,
  created_by text,
  updated_by text,
  is_deleted boolean NOT NULL DEFAULT false,
  deleted_at timestamp,
  deleted_by text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT drive_files_org_id_id_key UNIQUE (org_id, id),
  CONSTRAINT drive_files_drive_fk FOREIGN KEY (org_id, drive_id) REFERENCES drives (org_id, id),
  CONSTRAINT drive_files_folder_fk FOREIGN KEY (org_id, drive_id, folder_id)
    REFERENCES doc_folders (org_id, drive_id, id) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT drive_files_current_file_fk FOREIGN KEY (org_id, current_file_id) REFERENCES files (org_id, id),
  CONSTRAINT drive_files_name_check CHECK (char_length(name) BETWEEN 1 AND 255),
  CONSTRAINT drive_files_version_count_check CHECK (version_count >= 1),
  CONSTRAINT drive_files_deleted_check CHECK (is_deleted = (deleted_at IS NOT NULL))
);

-- A drive's live files, and its trash.
CREATE INDEX drive_files_org_drive_live_idx ON drive_files (org_id, drive_id) WHERE NOT is_deleted;
CREATE INDEX drive_files_org_drive_trash_idx ON drive_files (org_id, drive_id, deleted_at) WHERE is_deleted;
CREATE INDEX drive_files_current_file_idx ON drive_files (current_file_id);

-- One version of a drive file: its bytes (a files row, which belongs to this
-- one version only) and its number, from 1. Never updated.
CREATE TABLE drive_file_versions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  drive_file_id text NOT NULL,
  file_id text NOT NULL,
  version_number integer NOT NULL,
  created_by text,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT drive_file_versions_drive_file_fk FOREIGN KEY (org_id, drive_file_id) REFERENCES drive_files (org_id, id),
  CONSTRAINT drive_file_versions_file_fk FOREIGN KEY (org_id, file_id) REFERENCES files (org_id, id),
  CONSTRAINT drive_file_versions_number_key UNIQUE (drive_file_id, version_number),
  CONSTRAINT drive_file_versions_file_key UNIQUE (org_id, file_id),
  CONSTRAINT drive_file_versions_number_check CHECK (version_number >= 1)
);

-- Is this files row a drive file's version (attachment-access, the claim guards).
CREATE INDEX drive_file_versions_file_idx ON drive_file_versions (file_id);

-- A version's files row must be on nothing else: no message, task or
-- document, and not staged (a staged upload belongs to its uploader's
-- composer). Together with the claim guards in the API
-- (lib/drive-file-guards.ts) a drive file's bytes are read through its drive
-- alone. Never updated, so only an insert is checked.
CREATE FUNCTION drive_file_version_file_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.files f WHERE f.org_id = NEW.org_id AND f.id = NEW.file_id
      AND (f.message_id IS NOT NULL OR f.task_id IS NOT NULL OR f.staged_expires_at IS NOT NULL))
    OR EXISTS (SELECT 1 FROM public.message_attachments l WHERE l.org_id = NEW.org_id AND l.file_id = NEW.file_id)
    OR EXISTS (SELECT 1 FROM public.task_attachments l WHERE l.org_id = NEW.org_id AND l.file_id = NEW.file_id)
    OR EXISTS (SELECT 1 FROM public.document_attachments l WHERE l.org_id = NEW.org_id AND l.file_id = NEW.file_id) THEN
    RAISE EXCEPTION 'drive_file_versions: file % is attached elsewhere', NEW.file_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER drive_file_versions_file_check
  BEFORE INSERT OR UPDATE ON drive_file_versions
  FOR EACH ROW EXECUTE FUNCTION drive_file_version_file_check();
