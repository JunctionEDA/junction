-- A project's trash for whole documents (src/doc_trash.rs): a removed part studio, assembly, 3D model or PCB folder
-- keeps its row in documents, moved under the bookkeeping path .trash.collab/<batch>/<path>, and is listed here with
-- the path it had, so it can be restored as it was or purged for good.
CREATE TABLE IF NOT EXISTS doc_trash (
    doc_id      UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    batch       UUID NOT NULL,
    path        TEXT NOT NULL,
    doc_type    TEXT NOT NULL,
    removed_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    removed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS doc_trash_project ON doc_trash (project_id, batch);
