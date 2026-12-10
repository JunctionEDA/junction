-- The Library (home page and the Design Blocks pane's Community tab): design blocks and part libraries are private,
-- shared with a team, or public for everybody to browse and copy.  Blocks published before this were public.
ALTER TABLE public_design_blocks
    ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('private', 'team', 'public')),
    ADD COLUMN IF NOT EXISTS team_id    UUID REFERENCES teams(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS source_id  UUID,
    ADD COLUMN IF NOT EXISTS parts      INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS category   TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS public_design_blocks_visible ON public_design_blocks (visibility, updated_at DESC);
CREATE INDEX IF NOT EXISTS public_design_blocks_owner ON public_design_blocks (owner_id);

ALTER TABLE part_libraries
    ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'team', 'public')),
    ADD COLUMN IF NOT EXISTS team_id    UUID REFERENCES teams(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS uses       INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS part_libraries_public ON part_libraries (updated_at DESC) WHERE visibility = 'public';
