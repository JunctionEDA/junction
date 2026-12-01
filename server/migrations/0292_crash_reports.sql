-- Desktop crash reports (src/crash_reports.rs, common/crash_log.cpp): the desktop app writes a short text report when
-- it crashes or an error escapes an event handler, and sends it on its next start.  The maintainers read them on
-- /admin and through the MCP crash_reports tool.  Reports with the same fingerprint (kind + message, numbers and
-- addresses taken out) are the same bug.
CREATE TABLE crash_reports (
    id          BIGSERIAL PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT '',
    fatal       BOOLEAN NOT NULL DEFAULT FALSE,
    message     TEXT NOT NULL DEFAULT '',
    version     TEXT NOT NULL DEFAULT '',
    build       TEXT NOT NULL DEFAULT '',
    os          TEXT NOT NULL DEFAULT '',
    program     TEXT NOT NULL DEFAULT '',
    report      TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX crash_reports_fingerprint ON crash_reports (fingerprint, created_at DESC);
CREATE INDEX crash_reports_created ON crash_reports (created_at DESC);

-- Where each bug (fingerprint) stands: open, fixed or ignored, with a note.  A fixed bug reported again from another
-- version opens again.
CREATE TABLE crash_bugs (
    fingerprint TEXT PRIMARY KEY,
    status      TEXT NOT NULL DEFAULT 'open',
    note        TEXT NOT NULL DEFAULT '',
    fixed_in    TEXT NOT NULL DEFAULT '',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
