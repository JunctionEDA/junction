// symview/logic.ts — the Symbol Library Browser's list filtering and stepping (symbol_viewer_frame.cpp), as plain data.
import type { LibItem } from "../library/sources";
import { combinedMatcher, libSearchTerms, matcherFind, scoreTerms, strNumCmpNoCase } from "../library/core";

// ---------------------------------------------------------------- filters (SYMBOL_VIEWER_FRAME::ReCreateLibList / ReCreateSymbolList)
/** wxStringTokenizer( filter, " \t\r\n", wxTOKEN_STRTOK ), each token lower-cased. */
const filterTerms = (filter: string): string[] => (filter || "").split(/[ \t\r\n]+/).filter(Boolean).map((t) => t.toLowerCase());

/**
 * SYMBOL_VIEWER_FRAME::ReCreateLibList: a library is listed when every term's EDA_COMBINED_MATCHER( term, CTX_LIBITEM )
 * finds it in the lower-cased nickname (a library some term misses is in failedMatches); an empty filter lists all.
 */
export function libPassesFilter(filter: string, lib: string): boolean {
  const lower = lib.toLowerCase();
  return filterTerms(filter).every((term) => matcherFind(combinedMatcher(term), lower) >= 0);
}

/** wxString::IsNumber: an optional leading sign, then only ASCII digits. */
const isNumber = (s: string): boolean => s.length > 0 && /^[+-]?[0-9]*$/.test(s);
/** wxAtoi: the leading integer, 0 for none. */
const atoi = (s: string): number => { const m = /^[+-]?[0-9]+/.exec(s); return m ? parseInt(m[0], 10) : 0; };

/**
 * SYMBOL_VIEWER_FRAME::ReCreateSymbolList: a symbol stays unless some term scores nothing over LIB_SYMBOL::GetSearchTerms
 * (EDA_COMBINED_MATCHER::ScoreTerms), a numeric term counting as a match when it equals the symbol's pin count.
 */
export function symbolPassesFilter(filter: string, it: LibItem & { pins?: number }, libName = it.library || ""): boolean {
  const terms = libSearchTerms({ name: it.name, library: libName, keywords: it.keywords, description: it.description, kind: "symbol", units: it.units, footprint: it.footprint });
  for (const term of filterTerms(filter)) {
    let matched = scoreTerms(combinedMatcher(term), terms).score;
    if (isNumber(term) && it.pins !== undefined && atoi(term) === it.pins) matched++;
    if (!matched) return false;
  }
  return true;
}

/** ReCreateSymbolList's order: std::sort with StrNumCmp( b, a, IGNORE_CASE ) > 0, i.e. ascending by StrNumCmp. */
export const sortSymbols = <T extends { name: string }>(items: T[]): T[] => items.slice().sort((a, b) => -strNumCmpNoCase(b.name, a.name));

/** The previous / next symbol of the list (SYMBOL_VIEWER_FRAME::SelectNextSymbol / SelectPreviousSymbol): it stops at the
 *  ends, and with no row selected (wxNOT_FOUND) nothing changes. */
export function stepSymbol(names: string[], cur: string, dir: 1 | -1): string {
  const i = names.indexOf(cur); if (i < 0) return cur;
  const j = i + dir; return j >= 0 && j < names.length ? names[j] : cur;
}
