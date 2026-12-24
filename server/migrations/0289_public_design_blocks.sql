-- Design blocks shared publicly (forum request "public sharing of design blocks"): a copy of a block from a project's
-- design block library that anyone can find, preview and add to their own library.  Kept by its owner (one per owner
-- and name; publishing again replaces it) until they take it down.
CREATE TABLE IF NOT EXISTS public_design_blocks (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    keywords     TEXT NOT NULL DEFAULT '',
    sch          TEXT,
    pcb          TEXT,
    meta         TEXT,
    license      TEXT NOT NULL DEFAULT 'CC-BY-4.0',
    uses         INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (owner_id, name)
);
CREATE INDEX IF NOT EXISTS public_design_blocks_recent ON public_design_blocks (updated_at DESC);
