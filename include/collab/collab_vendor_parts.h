/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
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

#pragma once

#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include <kicommon.h>
#include <lib_id.h>
#include <lib_tree_item.h>
#include <libraries/library_table.h>
#include <nlohmann/json.hpp>
#include <wx/filename.h>
#include <wx/string.h>

class PROJECT;
class wxMenu;
class wxWindow;


/**
 * Vendor parts (LCSC, Mouser, DigiKey, Farnell) kept in a project, shared by the desktop Choose
 * Symbol and Choose Footprint dialogs: the collaboration server searches the vendors and
 * converts a part's drawings to KiCad (GET /api/parts/search, /api/parts/part).  A part someone
 * picks is kept in the project's vendor library ("LCSC", in the collaboration library folder
 * beside the project), so the schematic and the board find it like any other part.
 */
namespace COLLAB_VENDOR_PARTS
{

/// A string member of a JSON object, or empty.
KICOMMON_API wxString Text( const nlohmann::json& aObject, const char* aKey );

/// The nickname of the project's vendor part library: the server's "LCSC", or "Junction_LCSC"
/// when the project already uses "LCSC" for a library of its own.
KICOMMON_API wxString LibraryNickname( PROJECT& aProject );

/// How the project's tables name the vendor library: relative to the project, so it moves.
KICOMMON_API wxString TableUri( const wxString& aNickname, const wxString& aExtension );

/// Where the vendor library aNickname + aExtension is on disk.
KICOMMON_API wxFileName LibraryPath( PROJECT& aProject, const wxString& aNickname, const wxString& aExtension );

/// Make sure the project table has our row for aNickname; true when it does (or now does).
KICOMMON_API bool EnsureProjectRow( LIBRARY_TABLE_TYPE aType, const wxString& aNickname, const wxString& aUri,
                                    wxString& aError );

/**
 * Keep the part's footprint in the project, in <nick>.pretty, when the vendor drew one.  A KiCad
 * standard footprint (passives) is in KiCad's libraries already and is only named.
 *
 * @param aPart a GET /api/parts/part answer asked for with lib=aNickname.
 * @param aFootprint receives the footprint's LIB_ID, invalid when the part has none.
 * @return false, with aError saying why, when the footprint could not be kept.
 */
KICOMMON_API bool InstallFootprint( PROJECT& aProject, const nlohmann::json& aPart, const wxString& aNickname,
                                    LIB_ID& aFootprint, wxString& aError );

/// The vendor's display name: "LCSC", "Mouser", "DigiKey", "Farnell" (or the result's own).
KICOMMON_API wxString VendorName( const nlohmann::json& aResult );

/// One line for a search result: "LCSC C8734".
KICOMMON_API wxString ResultTitle( const nlohmann::json& aResult );

/**
 * Search results as rows of a chooser's "Vendors" group (LIB_TREE_MODEL_ADAPTER::AddSourceGroup):
 * named for the part number, described "Manufacturer - description", tagged with the vendor.
 * A row's LIB_ID nickname is the source prefix plus vendor and vendor id; RowOf maps it back
 * to the result.
 */
struct KICOMMON_API TREE_ROWS
{
    std::vector<std::unique_ptr<LIB_TREE_ITEM>> items;
    std::vector<LIB_TREE_ITEM*>                 rows;
    std::vector<wxString>                       origins;
    std::map<wxString, int>                     rowOf;     ///< row nickname -> index in the results

    int RowOf( const LIB_ID& aLibId ) const;
};

/**
 * @param aResults the search answer's "results".
 * @param aQuery the search text: the vendors matched every result to it, so it stays a search
 *               term of each row (the row may not show the field that matched).
 */
KICOMMON_API void BuildTreeRows( const nlohmann::json& aResults, const wxString& aQuery, TREE_ROWS& aOut,
                                 bool aSearching = false );

/**
 * One chooser's live search. Keep each vendor's answer (and pending request) until the
 * query changes so the source checkboxes can hide and restore rows immediately. An empty
 * query uses the recent parts list, in placement order.
 */
class KICOMMON_API CHOOSER_SEARCH
{
public:
    /**
     * @param aAssembly allowed LCSC classes ("basic", "preferred", "extended"). Empty
     *                  or all three includes unclassified parts as well.
     * @param aUpdate runs on the main thread with the visible results in arrival order,
     *                synchronously for cached results and as new vendors answer.
     */
    void Search( const wxString& aServerUrl, const wxString& aToken, const wxString& aQuery,
                 const std::set<std::string>& aAssembly,
                 std::function<void( const nlohmann::json& aSoFar, bool aDone )> aUpdate );

    /// Discard this query and ignore its outstanding replies. The next Search starts fresh.
    void Clear() { m_state.reset(); }

private:
    struct STATE;
    std::shared_ptr<STATE> m_state;
};

/// A vendor part was placed: it goes to the top of the person's recent list (POST /api/parts/recent),
/// in the background.  Nothing is said when it fails.
KICOMMON_API void RememberRecent( const wxString& aServerUrl, const wxString& aToken, const nlohmann::json& aResult );

/// The description of the Vendors group while it lists the recent parts.
KICOMMON_API wxString RecentSummary( const nlohmann::json& aAnswer );

/// The description of the Vendors group for a search answer: how many parts, or nothing found,
/// followed by the vendors that failed.
KICOMMON_API wxString ResultsSummary( const nlohmann::json& aAnswer, const wxString& aQuery );

/// The search answer's "results" (an empty array when it has none).
KICOMMON_API nlohmann::json Results( const nlohmann::json& aAnswer );

/**
 * A search result's price and stock as lines of a chooser's details pane: the unit price of the smallest break
 * with its vendor, the price breaks, the currency, the stock and the lead time (VENDOR_BOM::ListingPrice).
 */
KICOMMON_API wxString ListingHtml( const nlohmann::json& aResult );

/**
 * The price and stock of a part named by its fields (an LCSC, Mouser, DigiKey or Farnell number, or MPN +
 * Manufacturer), as lines of a chooser's details pane, from POST /api/parts/quote (the canvas price chip's quote,
 * kept in QuoteCache).  Empty when the fields name no part or nobody is signed in; "Asking the
 * distributors..." while the quote is on its way, and then aReady runs on the main thread (the caller checks the
 * part is still shown and asks again).
 */
KICOMMON_API wxString QuotedPriceHtml( const std::vector<std::pair<std::string, std::string>>& aFields,
                                       std::function<void()> aReady );

/// The quote line asked for an item, kept for the session (the canvas price chips and the choosers share it).
KICOMMON_API std::map<std::string, nlohmann::json>& QuoteCache();

/// "vendor:vendor_id" of a result, or empty.
KICOMMON_API std::string Key( const nlohmann::json& aResult );

/**
 * Show in Search: the part sources this person turned off ("kicad" for KiCad's own libraries, "lcsc", "mouser",
 * "digikey", "farnell"), kept on the server (GET/PUT /api/parts/sources) so the web choosers follow the same choice.
 * Empty until FetchHiddenSources has answered.
 */
KICOMMON_API const std::set<std::string>& HiddenSources();

/// Ask the server which sources are off, in the background; aChanged runs on the main thread when that differs
/// from what was known.
KICOMMON_API void FetchHiddenSources( const wxString& aServerUrl, const wxString& aToken,
                                      std::function<void()> aChanged );

/// Apply immediately, then sync the account preference in the background. aChanged runs
/// on a change or rollback. At least one vendor must stay visible.
KICOMMON_API void SetSourceShown( const std::string& aSource, bool aShown, wxWindow* aParent,
                                   const wxString& aServerUrl, const wxString& aToken,
                                   std::function<void()> aChanged );

/// The Vendors group's name: the vendors searched, as "Vendors (LCSC, DigiKey)".
KICOMMON_API wxString VendorsGroupName();

/// Append the "Show in Search" submenu (a check item per source) to a chooser's context menu.
KICOMMON_API void AppendShowInSearch( wxMenu& aMenu );

/**
 * The person picked aId from the menu AppendShowInSearch built: turn that source on or off on the server.
 * The same rules and notifications as SetSourceShown apply.
 */
KICOMMON_API void PickShowInSearch( int aId, wxWindow* aParent, const wxString& aServerUrl, const wxString& aToken,
                                    std::function<void()> aChanged );

} // namespace COLLAB_VENDOR_PARTS
