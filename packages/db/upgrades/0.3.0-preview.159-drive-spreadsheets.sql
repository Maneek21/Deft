-- Spreadsheets v1 in Deft Drive: document kind discriminator and 1:1
-- spreadsheet payload table. Add-only.
-- No IF NOT EXISTS on new tables: a same-named leftover fails the upgrade
-- instead of being recorded as applied.

-- Every Drive item in `documents` has a kind: rich-text 'document' (default
-- for all existing rows) or 'spreadsheet'. Postgres 16 executes ADD COLUMN
-- with a literal default as an instant metadata-only operation.
CREATE TYPE document_kind AS ENUM ('document', 'spreadsheet');

ALTER TABLE documents ADD COLUMN kind document_kind NOT NULL DEFAULT 'document';

CREATE INDEX documents_org_kind_live_idx ON documents (org_id, kind) WHERE is_deleted IS FALSE;

-- One-to-one payload table for spreadsheets (org-qualified key to documents).
-- Keeps spreadsheet Yjs state, raw snapshot, and derived computed cache
-- isolated from rich-text readers and ready to grow past the 2 MiB Yjs cap
-- later without touching `documents`. Access is governed exclusively by
-- `documents` through lib/document-access.ts.
CREATE TABLE document_spreadsheets (
  document_id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  format_version integer NOT NULL DEFAULT 1 CHECK (format_version >= 1),
  ydoc_state bytea,
  snapshot_json jsonb NOT NULL,
  computed_json jsonb NOT NULL,
  row_count integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  col_count integer NOT NULL DEFAULT 0 CHECK (col_count >= 0),
  populated_cell_count integer NOT NULL DEFAULT 0 CHECK (populated_cell_count >= 0),
  size_bytes integer NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  computed_revision bigint NOT NULL DEFAULT 0 CHECK (computed_revision >= 0),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_spreadsheets_org_doc_key UNIQUE (org_id, document_id),
  CONSTRAINT document_spreadsheets_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id)
);

-- Refuse a spreadsheet payload row whose parent `documents` row is not a
-- spreadsheet. Runs on insert or when the org or document reference changes.
CREATE FUNCTION document_spreadsheets_kind_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.documents d
    WHERE d.org_id = NEW.org_id AND d.id = NEW.document_id AND d.kind = 'spreadsheet'
  ) THEN
    RAISE EXCEPTION 'document_spreadsheets: document % in workspace % is not a spreadsheet', NEW.document_id, NEW.org_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_spreadsheets_kind_check
  BEFORE INSERT OR UPDATE OF org_id, document_id ON document_spreadsheets
  FOR EACH ROW EXECUTE FUNCTION document_spreadsheets_kind_check();

-- Refuse mutating documents.kind after creation so rich-text and spreadsheet
-- payloads can never become mismatched.
CREATE FUNCTION documents_kind_immutable() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'documents.kind is immutable (document %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER documents_kind_immutable
  BEFORE UPDATE OF kind ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_kind_immutable();
