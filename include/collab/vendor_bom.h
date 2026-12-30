/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * @file vendor_bom.h
 * The bill of materials with vendor parts, shared by the desktop's Bill of Materials with Vendor Prices dialog (both
 * editors), the engine's analysis kind vendor_bom and the web editor's BOM views.  A line-for-line port of the web
 * editor's server/web/domains/pcb/parts: bom.ts (lines, price breaks, totals, the JLCPCB and full CSV), lifecycle.ts
 * (part health), bom-checks.ts (ActiveBOM-style checks and part choices) and supply.ts (live pricing across
 * distributors and supply risk).  Everything is JSON in the shapes those modules use, so the two give the same
 * answer (tools/wasm-engine/compare/bom-compare.cjs).
 */

#ifndef VENDOR_BOM_H
#define VENDOR_BOM_H

#include <string>
#include <utility>
#include <vector>

#include <kicommon.h>
#include <nlohmann/json.hpp>

namespace VENDOR_BOM
{

using json = nlohmann::json;
using FIELDS = std::vector<std::pair<std::string, std::string>>;

/// One part (symbol or footprint) that belongs on the BOM, as the host found it: power symbols, parts left out of
/// the BOM and do-not-populate parts already dropped.  sheet is empty for the open document; other sheets' parts
/// count but cannot be edited from the dialog (bom.ts collect's `others`).
struct BOM_PART
{
    std::string ref, id, sheet, value, footprint;
    FIELDS      fields;
    std::string symbol;   ///< Library item name, without the library prefix.
};

/// Which vendor part a set of fields names: { vendor (null or lcsc|mouser|digikey|farnell), vendorId, mpn, manufacturer }.
KICOMMON_API json VendorRef( const FIELDS& aFields );

/// The parts grouped into lines (bom.ts collect).  aIsSch: another unit of a reference already seen is the same part.
KICOMMON_API json Collect( const std::vector<BOM_PART>& aParts, bool aIsSch );

/// Natural order of references ("C2" before "C10"), as String.localeCompare with numeric: true sorts them.
KICOMMON_API int NaturalCompare( const std::string& a, const std::string& b );

/// The price break that applies when buying aQty (null when there is none).
KICOMMON_API json PriceAt( const json& aPrices, double aQty );
KICOMMON_API json Totals( const json& aLines, int aBoards );
KICOMMON_API std::string JlcCsv( const json& aLines );
KICOMMON_API std::string FullCsv( const json& aLines, int aBoards );

/// lifecycle.ts: a vendor's lifecycle wording as one of a few kinds, and a part's health for aNeed pieces.
KICOMMON_API std::string LifecycleOf( const std::string& aStatus );
KICOMMON_API json PartHealth( const json& aPart, double aNeed );
KICOMMON_API json RiskCounts( const json& aLines, int aBoards );
KICOMMON_API std::string RiskText( const json& aCounts );

/// bom-checks.ts
KICOMMON_API json ParseChoices( const std::string& aText );
KICOMMON_API std::string ChoiceText( const json& aChoice );
KICOMMON_API std::string FootprintSize( const std::string& aFootprint );
KICOMMON_API std::string PackageSize( const std::string& aPackage );
KICOMMON_API json BomChecks( const json& aLines, int aBoards );
KICOMMON_API std::string AlternateQuery( const json& aLine );
KICOMMON_API json RankAlternates( const json& aLine, const json& aHits, int aBoards );
KICOMMON_API json SwitchFields( const json& aLine, const json& aNextFields, const json& aNext );
KICOMMON_API extern const char* const CHOICES_FIELD;

/// supply.ts
KICOMMON_API json PriceOffer( const json& aOffer, double aNeed );
KICOMMON_API json BestOffer( const json& aOffers, double aNeed );
KICOMMON_API json SupplyRisk( const json& aOffers, double aNeed, int aAlternates );
KICOMMON_API json Summarize( const json& aLines, const json& aQuotes );
KICOMMON_API json QuoteItems( const json& aLines );
/// The lines with quantity, alternates and whether a part is chosen, as the BOM view hands them to Summarize.
KICOMMON_API json SummaryInput( const json& aLines, int aBoards );

/**
 * The price and stock chip on the selected part (the canvas chip in both editors, MCP get_component price): the
 * quote item to ask POST /api/parts/quote for (null when the fields name no part), and with that item's quote line,
 * the chip for aQty pieces: unit price at the best distributor, stock across distributors, supply risk level and a
 * short text.  parts/supply.ts priceChip is the web twin.
 */
KICOMMON_API json PriceChipItem( const FIELDS& aFields, const std::string& aKey );
KICOMMON_API json PriceChip( const FIELDS& aFields, const json& aQuoteLine, double aQty );
/// A price as the chip writes it: "$0.0123", "€1.20", "12.50 SEK".
KICOMMON_API std::string MoneyText( double aValue, const std::string& aCurrency );

/**
 * A vendor listing's price and stock as the choosers show them (Choose Symbol / Choose Footprint vendor rows and
 * details, MCP find_parts): the price breaks sorted by quantity, the unit price of the smallest break, its
 * currency, the stock, and short texts ("$1.234", "1,200 in stock", "$1.234 · 1,200 in stock").  aPrices is a
 * search result's "prices" ([{qty, price, currency}]), aStock its "stock" (a number or null).
 * parts/price-chip.ts listingPrice is the web twin.
 */
KICOMMON_API json ListingPrice( const json& aPrices, const json& aStock );

/// A number as JavaScript's String() writes it, and Number.toFixed and toLocaleString("en-US") for whole numbers.
KICOMMON_API std::string JsNum( double aValue );
KICOMMON_API std::string ToFixed( double aValue, int aDigits );
KICOMMON_API std::string Grouped( double aValue );

/**
 * The whole BOM in one answer (analysis kind vendor_bom): the lines (aRequest.lines, else aCollected), each with the
 * vendor's part from aRequest.parts ("vendor:id" -> part, or { error }) and its health, the totals, risk counts and
 * text, the checks, both CSV files, the quote items and, with aRequest.quotes (POST /api/parts/quote's answer), the
 * supply summary.  aRequest.boards is the number of boards (1).
 */
KICOMMON_API json BomJson( const json& aRequest, const json& aCollected );

} // namespace VENDOR_BOM

#endif
