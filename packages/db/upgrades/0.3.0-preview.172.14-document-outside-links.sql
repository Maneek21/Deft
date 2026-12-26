-- Links to a copy of a document: whoever holds one can read the copy without
-- an account, until the link ends or is turned off. Add-only. No IF NOT
-- EXISTS: a same-named leftover fails the upgrade instead of being recorded
-- as applied.
--
-- The token columns are those of drive_file_links: token_hash is the hex
-- sha256 of the token and is what opening looks up; token_encrypted is the
-- token encrypted with the server's ENCRYPTION_KEY, so an editor can copy a
-- live link again. title and content are the copy, made for people outside.
-- Turning a link off deletes its row and so its copy, and the cleanup deletes
-- those that ended. kept_in_drive_id is, as there, the drive the document was
-- in when the link's maker left; null while the link hangs on its maker.
-- Deleting the document for good removes its links.
CREATE TABLE document_outside_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  document_id text NOT NULL,
  token_hash text NOT NULL,
  token_encrypted text NOT NULL,
  title text NOT NULL,
  content jsonb NOT NULL,
  copy_bytes integer NOT NULL,
  copied_at timestamp NOT NULL DEFAULT now(),
  created_by text NOT NULL REFERENCES users(id),
  expires_at timestamp NOT NULL,
  open_count integer NOT NULL DEFAULT 0,
  last_opened_at timestamp,
  kept_in_drive_id text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_outside_links_org_id_id_key UNIQUE (org_id, id),
  CONSTRAINT document_outside_links_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id) ON DELETE CASCADE,
  CONSTRAINT document_outside_links_token_hash_key UNIQUE (token_hash),
  CONSTRAINT document_outside_links_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_outside_links_expires_check CHECK (expires_at > created_at AND expires_at <= created_at + interval '90 days'),
  CONSTRAINT document_outside_links_copy_bytes_check CHECK (copy_bytes >= 0),
  CONSTRAINT document_outside_links_open_count_check CHECK (open_count >= 0)
);

CREATE INDEX document_outside_links_document_idx ON document_outside_links (org_id, document_id);
CREATE INDEX document_outside_links_org_created_idx ON document_outside_links (org_id, created_at DESC, id DESC);
CREATE INDEX document_outside_links_expires_idx ON document_outside_links (expires_at);

-- The images of a link's copy, numbered as the copy names them: the page
-- outside asks for a number and never sees a file id. The bytes stay the
-- document's own file.
CREATE TABLE document_outside_link_images (
  org_id text NOT NULL,
  link_id text NOT NULL,
  position integer NOT NULL,
  file_id text NOT NULL,
  mime_type text NOT NULL,
  content_sha256 text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_outside_link_images_pkey PRIMARY KEY (link_id, position),
  CONSTRAINT document_outside_link_images_link_fk FOREIGN KEY (org_id, link_id) REFERENCES document_outside_links (org_id, id) ON DELETE CASCADE,
  CONSTRAINT document_outside_link_images_file_fk FOREIGN KEY (org_id, file_id) REFERENCES files (org_id, id) ON DELETE CASCADE,
  CONSTRAINT document_outside_link_images_position_check CHECK (position >= 0),
  CONSTRAINT document_outside_link_images_mime_type_check CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp'))
);

CREATE INDEX document_outside_link_images_file_idx ON document_outside_link_images (org_id, file_id);

-- Who made a link must be in its workspace. It runs only when that changes.
CREATE FUNCTION document_outside_link_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.created_by) THEN
    RAISE EXCEPTION 'document_outside_links: maker % is not in workspace %', NEW.created_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_outside_links_check
  BEFORE INSERT OR UPDATE OF org_id, created_by ON document_outside_links
  FOR EACH ROW EXECUTE FUNCTION document_outside_link_check();
