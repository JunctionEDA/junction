-- A vendor model checked against its footprint's pads and holes (src/parts/model_fit.rs): the footprint text the
-- check reads, what it was run on (fit_key: model, offset, turn and footprint), and, when the vendor's numbers put
-- the model beside its pads, the turn and move of the served file that seats it (NULL: served as it is).
ALTER TABLE part_model_names ADD COLUMN IF NOT EXISTS fit_footprint TEXT;
ALTER TABLE part_model_names ADD COLUMN IF NOT EXISTS fit_key TEXT;
ALTER TABLE part_model_names ADD COLUMN IF NOT EXISTS fit_rotate TEXT;
ALTER TABLE part_model_names ADD COLUMN IF NOT EXISTS fit_move TEXT;
ALTER TABLE part_model_names ADD COLUMN IF NOT EXISTS fit_note TEXT;
