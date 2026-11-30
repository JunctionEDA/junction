-- The last plugin list read from KiCad's Plugin and Content Manager repository, kept so that the web
-- editor's plugin catalog still shows it when the repository is down (src/pcm.rs).  One row per
-- repository address; `packages` is the plugin packages of its package list.
CREATE TABLE IF NOT EXISTS pcm_cache (
    repo       TEXT PRIMARY KEY,
    packages   JSONB NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
