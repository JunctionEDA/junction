// extensions.ts — the list of studio extensions (ui/studio.ts StudioExtension), in a module of its own with no
// imports, so it is there before any file that pushes onto it runs, whatever order a bundle loads them in.
import type { PartStudio } from "./studio";

/**
 * Something that lives as long as a part studio is open and is not a tool, a panel or a feature: a link to
 * another document, a presence layer.  It is called with each studio as it opens and may return what to do when
 * the studio closes.  Register at module load (`studioExtensions.push(...)`) from a file the page bundle imports
 * (a panel, a tool).
 */
export type StudioExtension = (studio: PartStudio) => (() => void) | void;
export const studioExtensions: StudioExtension[] = [];
