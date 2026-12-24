-- Design assertions (src/lifecycle.rs, pcbnew/analysis/design_assertions.cpp): a requirement can carry checks the
-- board engine measures ("length USB_DP <= 50 mm"), one per line, and the outcome of their last run.
ALTER TABLE requirements ADD COLUMN IF NOT EXISTS assertion TEXT NOT NULL DEFAULT '';
-- {pass, lines: [{line, check, pass, measured, unit, limit, detail}], docId, seq, at, by}
ALTER TABLE requirements ADD COLUMN IF NOT EXISTS result JSONB;
