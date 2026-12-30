-- Comments that are pinned to nothing.
--
-- A thread is on a document (doc_id) or on the project as a whole (project_id): exactly one of the two is set, for
-- a root and for its replies.  A project-wide thread hangs on no document, so it works in a project without any,
-- and outlives every document that is deleted.
--
-- On a document, anchor_kind 'document' says the thread is about the document as a whole: its x_nm and y_nm are
-- no place.  A client that draws pins is only given such a thread when it asks for them (http.rs, list_comments).
ALTER TABLE comments ALTER COLUMN doc_id DROP NOT NULL;
ALTER TABLE comments ADD COLUMN project_id UUID REFERENCES projects(id) ON DELETE CASCADE;

ALTER TABLE comments
    ADD CONSTRAINT comments_place_check CHECK ((doc_id IS NULL) <> (project_id IS NULL));

CREATE INDEX comments_project_idx ON comments (project_id, id) WHERE project_id IS NOT NULL;

ALTER TABLE comments DROP CONSTRAINT comments_anchor_kind_check;
ALTER TABLE comments
    ADD CONSTRAINT comments_anchor_kind_check
    CHECK (anchor_kind IS NULL OR anchor_kind IN ('item', 'net', 'document'));
