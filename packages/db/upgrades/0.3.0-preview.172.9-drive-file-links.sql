-- Download links for files in drives: whoever holds one can download one
-- version of one file without an account, until the link ends or is turned
-- off. Add-only. No IF NOT EXISTS: a same-named leftover fails the upgrade
-- instead of being recorded as applied.
--
-- token_hash is the hex sha256 of the token and is what a download looks up.
-- token_encrypted is the token encrypted with the server's ENCRYPTION_KEY, so
-- an editor can copy a live link again; it is cleared when the link is turned
-- off or has ended. A link turned off with no person is one whose maker
-- became a guest, or left when they could no longer share the file.
-- kept_in_drive_id is set when the maker leaves and the link keeps working
-- without them: the drive the file was in then. It is no foreign key, so it
-- never stands in the way of deleting a drive. Deleting the file, or its
-- version, for good removes its links.
CREATE TABLE drive_file_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  drive_file_id text NOT NULL,
  file_id text NOT NULL,
  token_hash text NOT NULL,
  token_encrypted text,
  created_by text NOT NULL REFERENCES users(id),
  expires_at timestamp NOT NULL,
  download_count integer NOT NULL DEFAULT 0,
  last_downloaded_at timestamp,
  turned_off_at timestamp,
  turned_off_by text REFERENCES users(id),
  kept_in_drive_id text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT drive_file_links_file_fk FOREIGN KEY (org_id, drive_file_id) REFERENCES drive_files (org_id, id) ON DELETE CASCADE,
  CONSTRAINT drive_file_links_version_fk FOREIGN KEY (org_id, file_id) REFERENCES drive_file_versions (org_id, file_id) ON DELETE CASCADE,
  CONSTRAINT drive_file_links_token_hash_key UNIQUE (token_hash),
  CONSTRAINT drive_file_links_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT drive_file_links_expires_check CHECK (expires_at > created_at AND expires_at <= created_at + interval '90 days'),
  CONSTRAINT drive_file_links_download_count_check CHECK (download_count >= 0),
  CONSTRAINT drive_file_links_turned_off_check CHECK (turned_off_by IS NULL OR turned_off_at IS NOT NULL),
  CONSTRAINT drive_file_links_token_encrypted_check CHECK (turned_off_at IS NULL OR token_encrypted IS NULL)
);

CREATE INDEX drive_file_links_file_idx ON drive_file_links (org_id, drive_file_id);
CREATE INDEX drive_file_links_version_idx ON drive_file_links (org_id, file_id);
CREATE INDEX drive_file_links_org_created_idx ON drive_file_links (org_id, created_at DESC, id DESC) WHERE turned_off_at IS NULL;

-- Who made or turned off a link must be in its workspace, and the version must
-- be one of the link's own file. It runs only when those change.
CREATE FUNCTION drive_file_link_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.created_by) THEN
    RAISE EXCEPTION 'drive_file_links: maker % is not in workspace %', NEW.created_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.turned_off_by IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.turned_off_by) THEN
    RAISE EXCEPTION 'drive_file_links: % is not in workspace %', NEW.turned_off_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.drive_file_versions v
    WHERE v.org_id = NEW.org_id AND v.drive_file_id = NEW.drive_file_id AND v.file_id = NEW.file_id) THEN
    RAISE EXCEPTION 'drive_file_links: % is not a version of file %', NEW.file_id, NEW.drive_file_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER drive_file_links_check
  BEFORE INSERT OR UPDATE OF org_id, drive_file_id, file_id, created_by, turned_off_by ON drive_file_links
  FOR EACH ROW EXECUTE FUNCTION drive_file_link_check();

-- The workspace's switch for these links. No row means on.
CREATE TABLE drive_file_link_settings (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  updated_by text NOT NULL REFERENCES users(id),
  updated_at timestamp NOT NULL DEFAULT now(),
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE FUNCTION drive_file_link_settings_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.updated_by) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'drive_file_link_settings: user % is not in workspace %', NEW.updated_by, NEW.org_id
    USING ERRCODE = 'foreign_key_violation';
END;
$$;

CREATE TRIGGER drive_file_link_settings_member_check
  BEFORE INSERT OR UPDATE OF org_id, updated_by ON drive_file_link_settings
  FOR EACH ROW EXECUTE FUNCTION drive_file_link_settings_member_check();
