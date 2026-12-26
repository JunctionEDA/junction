-- Which part sources each person keeps out of part search (src/parts/sources.rs): "kicad" (the
-- libraries of the global library table, in the symbol/footprint choosers) and the vendors
-- (lcsc, mouser, digikey, farnell).  A source with no row is shown, so new people see them all.
-- The web and desktop choosers, the Vendor Parts dialog and the MCP find_parts tool read it.
CREATE TABLE hidden_part_sources (
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source  TEXT NOT NULL,
    PRIMARY KEY (user_id, source)
);
