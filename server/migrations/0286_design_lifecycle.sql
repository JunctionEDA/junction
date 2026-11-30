-- Design lifecycle (Altium's managed content and Project Releaser, Cadence's library revisions): revisions of a
-- project's design blocks and library parts (symbols, footprints) kept on the server with a lifecycle state, the
-- project's releases (a revision name tied to a kept version, frozen with the checks it passed), and requirements
-- linked to the parts, nets and rules that meet them.
CREATE TABLE IF NOT EXISTS item_revisions (
    id          BIGSERIAL PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,            -- block, symbol or footprint
    item        TEXT NOT NULL,            -- "library:name"
    revision    INTEGER NOT NULL,
    state       TEXT NOT NULL DEFAULT 'released',   -- draft, released, obsolete
    content     JSONB NOT NULL DEFAULT '{}'::jsonb,  -- {sch, pcb, json} for a block, {text} for a part
    hash        TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, kind, item, revision)
);
CREATE INDEX IF NOT EXISTS item_revisions_item ON item_revisions (project_id, kind, item, revision DESC);

CREATE TABLE IF NOT EXISTS project_releases (
    id          BIGSERIAL PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    revision    TEXT NOT NULL,
    version_id  UUID REFERENCES versions(id) ON DELETE SET NULL,
    state       TEXT NOT NULL DEFAULT 'released',   -- released, obsolete
    notes       TEXT NOT NULL DEFAULT '',
    checks      JSONB NOT NULL DEFAULT '{}'::jsonb,
    fab_token   TEXT,
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, revision)
);

CREATE TABLE IF NOT EXISTS requirements (
    id          BIGSERIAL PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,            -- REQ-1
    title       TEXT NOT NULL,
    text        TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'open',       -- open, met, failed, waived
    links       JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{kind: ref | net | rule | document | measure, target, note}]
    verification TEXT NOT NULL DEFAULT '',
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, key)
);
