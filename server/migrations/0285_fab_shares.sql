-- Fabrication packages shared with a manufacturer (Altium's "share with a manufacturer"): a link anyone holding it
-- can open without an account, to see the board's summary and download the package.  Kept until it expires or is
-- revoked; the bytes are its own (project_exports are pruned after two weeks).
CREATE TABLE IF NOT EXISTS fab_shares (
    token       TEXT PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    bytes       BYTEA NOT NULL,
    summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
    note        TEXT NOT NULL DEFAULT '',
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL,
    revoked_at  TIMESTAMPTZ,
    downloads   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS fab_shares_project ON fab_shares (project_id, created_at DESC);
