-- Project docs and a task's linked docs: three link tables. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- A link is a pointer. It gives nobody a role on the drive or the document
-- it names: what a person may open is still decided by drive_members and
-- document_shares alone. Every read of a link goes through the document
-- access check (apps/api/src/lib/linked-documents.ts).
--
-- Deleting a project, a task, a drive or a document removes its links.
-- Links are never changed after they are written, so there is no updated_at,
-- and removing one deletes the row.

-- The drives linked to a project: any number, each once. The drive key is
-- org-qualified. projects has no (org_id, id) key to reference, and an
-- upgrade may not add one, so a trigger checks that the project is in the
-- link's workspace (as document_event_link_check does for an event).
CREATE TABLE project_drive_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  drive_id text NOT NULL,
  linked_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT project_drive_links_drive_fk FOREIGN KEY (org_id, drive_id) REFERENCES drives (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_drive_links_project_drive_key UNIQUE (project_id, drive_id)
);

-- A drive's links (its key above).
CREATE INDEX project_drive_links_drive_idx ON project_drive_links (org_id, drive_id);

-- The documents linked to a project, each once. The document key is
-- org-qualified; the project is checked by the trigger below.
CREATE TABLE project_document_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  document_id text NOT NULL,
  linked_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT project_document_links_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_document_links_project_document_key UNIQUE (project_id, document_id)
);

-- A document's links (its key above).
CREATE INDEX project_document_links_document_idx ON project_document_links (org_id, document_id);

-- The documents linked to a task, each once. Both keys are org-qualified.
CREATE TABLE task_document_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  task_id text NOT NULL,
  document_id text NOT NULL,
  linked_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT task_document_links_task_fk FOREIGN KEY (org_id, task_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
  CONSTRAINT task_document_links_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id) ON DELETE CASCADE,
  CONSTRAINT task_document_links_task_document_key UNIQUE (task_id, document_id)
);

-- A document's links (its key above).
CREATE INDEX task_document_links_document_idx ON task_document_links (org_id, document_id);

-- A link's project must be one of its workspace's projects, checked when the
-- project or the org is written. A trigger, not an (org_id, project_id) key:
-- projects has no (org_id, id) key and the add-only check refuses a new
-- unique index on an existing table. A project's org_id never changes after
-- it is written.
CREATE FUNCTION project_link_org_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.projects p WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '%: project % is not in workspace %', TG_TABLE_NAME, NEW.project_id, NEW.org_id
    USING ERRCODE = 'foreign_key_violation';
END;
$$;

CREATE TRIGGER project_drive_links_project_check
  BEFORE INSERT OR UPDATE OF org_id, project_id ON project_drive_links
  FOR EACH ROW EXECUTE FUNCTION project_link_org_check();

CREATE TRIGGER project_document_links_project_check
  BEFORE INSERT OR UPDATE OF org_id, project_id ON project_document_links
  FOR EACH ROW EXECUTE FUNCTION project_link_org_check();

-- users are global, so the person who made a link must have an org_members
-- row in the link's workspace, as document_access_request_member_check holds
-- a requester. It runs only when the org or the person is set, and a link
-- whose person was removed (linked_by is null) passes.
CREATE FUNCTION document_link_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.linked_by IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.linked_by) THEN
    RAISE EXCEPTION '%: user % is not in workspace %', TG_TABLE_NAME, NEW.linked_by, NEW.org_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER project_drive_links_member_check
  BEFORE INSERT OR UPDATE OF org_id, linked_by ON project_drive_links
  FOR EACH ROW EXECUTE FUNCTION document_link_member_check();

CREATE TRIGGER project_document_links_member_check
  BEFORE INSERT OR UPDATE OF org_id, linked_by ON project_document_links
  FOR EACH ROW EXECUTE FUNCTION document_link_member_check();

CREATE TRIGGER task_document_links_member_check
  BEFORE INSERT OR UPDATE OF org_id, linked_by ON task_document_links
  FOR EACH ROW EXECUTE FUNCTION document_link_member_check();
