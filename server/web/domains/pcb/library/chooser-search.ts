// One chooser query. While indexes and vendor replies arrive, only a new index needs scoring.
import { compileLibSearch, libSearchTerms, parseLibId, scoreItem, strNumCmpNoCase } from "./core";
import type { LibItem, LibKind } from "./sources";

interface Match { it: LibItem; score: number; exact: boolean }
export interface RankedItems { items: Match[]; best: number; exact: boolean; hasItems: boolean }

export class ChooserSearch {
  private readonly indexes = new WeakMap<LibItem[], RankedItems>();
  private readonly matchers;
  readonly searching: boolean;
  readonly byScore: boolean;

  constructor(private readonly kind: LibKind, readonly query: string, readonly columns: string[], readonly sortMode: "alpha" | "best") {
    this.matchers = compileLibSearch(query);
    this.searching = this.matchers.length > 0;
    this.byScore = this.searching && sortMode === "best";
  }

  rank(type: "lib" | "source" | "placed" | "recent", all: LibItem[], expanded: boolean): RankedItems {
    // A collapsed library with no query only needs a disclosure arrow. Don't sort its contents.
    if (!this.searching && !expanded) return { items: [], best: 0, exact: false, hasItems: !!all.length };
    const intrinsic = type === "lib";
    if (intrinsic) {
      const cached = this.indexes.get(all);
      if (cached) return cached;
    }
    const items: Match[] = [];
    let best = 0, exact = false;
    if (!this.searching || type === "source") {
      // Registered sources do their own filtering and ranking.
      for (const it of all) items.push({ it, score: 1, exact: false });
      if (items.length) best = 1;
    } else {
      // Most typed part numbers match very few rows. For a plain word, check the unsplit
      // fields before expanding keywords and scoring. Patterns still use the full matcher.
      const word = this.matchers.find(m => /^[a-z0-9_-]{3,}$/.test(m.pattern))?.pattern;
      for (const it of all) {
        const library = it.library || parseLibId(it.id).lib;
        if (word && ![library, it.name, it.description, it.keywords, it.footprint, it.value, it.reference, it.datasheet, "units=" + (it.units || 1)]
          .join("\n").toLowerCase().includes(word)) continue;
        const fields = { Value: it.value || it.name, Footprint: it.footprint || "", Keywords: it.keywords || "", Reference: it.reference || "", Datasheet: it.datasheet || "" };
        const terms = libSearchTerms({ name: it.name, description: it.description, keywords: it.keywords, library,
          kind: this.kind, units: it.units, footprint: it.footprint, fields, columns: this.columns });
        const m = scoreItem(this.matchers, terms);
        if (!m.score) continue;
        items.push({ it, score: m.score, exact: m.exact });
        best = Math.max(best, m.score);
        exact ||= m.exact;
      }
    }
    // LIB_TREE_NODE::Compare: equal ranks in Recent and Already Placed keep their original order.
    if (intrinsic || (this.byScore && type !== "source")) {
      items.sort((a, b) => (this.byScore && a.exact !== b.exact ? (a.exact ? -1 : 1) : 0)
        || (this.byScore ? b.score - a.score : 0) || (intrinsic ? strNumCmpNoCase(a.it.name, b.it.name) : 0));
    }
    const ranked = { items, best, exact, hasItems: !!items.length };
    if (intrinsic) this.indexes.set(all, ranked);
    return ranked;
  }
}
