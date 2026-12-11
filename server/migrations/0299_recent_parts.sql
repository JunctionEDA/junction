-- Vendor parts each person placed lately (src/parts/recent.rs): the "Recently Used"
-- list of the Vendor Parts dialog and of the symbol/footprint choosers, on the web
-- and in the desktop app.  References only; what the part is lives in `parts`.
CREATE TABLE recent_parts (
    user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vendor    TEXT NOT NULL,
    vendor_id TEXT NOT NULL,
    used_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vendor, vendor_id)
);
CREATE INDEX recent_parts_user_idx ON recent_parts (user_id, used_at DESC);
