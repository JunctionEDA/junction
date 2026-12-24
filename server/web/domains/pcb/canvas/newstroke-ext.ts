// canvas/newstroke-ext.ts — the entry of static/dist/newstroke-ext.js (npm run build:newstroke): the Newstroke glyphs
// beyond newstroke-data.ts's ranges (common/newstroke_font.cpp up to U+FFEE), a few MB that the stroke font
// (stroke-font.ts) fetches the first time a text needs one.  Loading it hands the table to every copy of the stroke
// font on the page (each bundle carries its own), which then lays its text out again.  A node host (the MCP host,
// the harness) imports this module directly, so its text measures with the whole table from the start.
import { NEWSTROKE_EXT } from "./newstroke-ext-data";
import { installStrokeFontExt } from "./newstroke-ext-hook";

installStrokeFontExt(NEWSTROKE_EXT);
