-- Project secrets (sealed with the server's key: database library passwords, webhook signing keys), the project's
-- PLM webhooks (Altium's PLM integration: a release is pushed to Arena, Windchill, Teamcenter or any endpoint), and
-- uploaded SQLite part databases for database libraries are ordinary project files.
CREATE TABLE IF NOT EXISTS project_secrets (
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    sealed      BYTEA NOT NULL,
    updated_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, name)
);

CREATE TABLE IF NOT EXISTS project_webhooks (
    id          BIGSERIAL PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '',
    url         TEXT NOT NULL,
    events      TEXT[] NOT NULL DEFAULT ARRAY['release']::TEXT[],
    secret_name TEXT,                          -- the project secret that signs each delivery (X-Junction-Signature)
    enabled     BOOLEAN NOT NULL DEFAULT true,
    last_status INTEGER,
    last_error  TEXT,
    last_at     TIMESTAMPTZ,
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_webhooks_project ON project_webhooks (project_id);
