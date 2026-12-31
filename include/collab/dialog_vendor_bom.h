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
 * @file dialog_vendor_bom.h
 * Tools > Bill of Materials with Vendor Prices... and Tools > Part Libraries... of the board and the schematic
 * editor: the web editor's Vendor Parts dialog's BOM and My Libraries tabs (server/web/domains/pcb/parts/ui.ts,
 * bomview.ts), packaged with the desktop app. Native dialogs remain available without a web view. The BOM itself
 * (lines, prices, checks, supply risk) is the shared core
 * common/collab/vendor_bom.cpp; the vendors and the saved libraries are the server's (/api/parts, /api/libraries).
 */

#ifndef DIALOG_VENDOR_BOM_H
#define DIALOG_VENDOR_BOM_H

#include <functional>
#include <map>
#include <optional>
#include <string>
#include <vector>

#include <collab/vendor_bom.h>
#include <dialog_shim.h>
#include <kicommon.h>
#include <nlohmann/json.hpp>

class wxButton;
class wxListCtrl;
class wxListEvent;
class wxSpinCtrl;
class wxStaticText;


/// What the editor that opens a vendor dialog does for it.
struct VENDOR_HOST
{
    /// the parts that belong on the BOM, now (the schematic: every sheet; the board: its footprints)
    std::function<std::vector<VENDOR_BOM::BOM_PART>()> parts;
    bool     isSch = false;
    /// "this board", "3 sheets": what the BOM covers, for the summary line
    wxString what;
    /// the project's name, for the names of the CSV files
    wxString projectName;
    /// write fields onto the parts with these ids (symbols or footprints) as one undoable commit; false when none
    /// of them is there any more
    std::function<bool( const std::vector<std::string>& aIds, const nlohmann::json& aFields,
                        const wxString& aLabel )>
            assign;
    /// Apply a reviewed list of { ids, fields } in a single undo step.
    std::function<bool( const nlohmann::json& aBatch, const wxString& aLabel )> assignBatch;
    /// Fields by part ID, or empty if any entry is invalid or repeated sheets disagree.
    static std::map<std::string, nlohmann::json> BatchFields( const nlohmann::json& aBatch );
    /// Back both assignment paths with one editor commit. Reviewed batches require all IDs to resolve.
    void SetAssignments( std::function<bool( const std::map<std::string, nlohmann::json>&,
                                              const wxString&, bool aRequireAll )> aAssign );
    /// show (select and centre on) the parts with these ids; an empty list clears
    std::function<void( const std::vector<std::string>& aIds )> show;
    /// place a saved library's part (GET /api/parts/part's answer, drawn in library aNickname) on the cursor;
    /// false with a reason when it cannot be placed here
    std::function<bool( const nlohmann::json& aPart, const wxString& aNickname, wxString& aError )> place;
    /// the online project the editor is in ("" when it is not shared)
    wxString projectId;
    /// The project library InstallFootprint will write to, distinct from a saved online library.
    wxString projectLibrary;
};

/// Open the bundled Vendor Parts dialog at the BOM or My Libraries.
void ShowVendorParts( wxWindow* aParent, VENDOR_HOST aHost, bool aLibraries );


/// Tools > Bill of Materials with Vendor Prices...
class DIALOG_VENDOR_BOM : public DIALOG_SHIM
{
public:
    DIALOG_VENDOR_BOM( wxWindow* aParent, VENDOR_HOST aHost );

private:
    void collect();
    void fetchParts();
    void liveQuote();
    void refresh();
    void exportCsv( bool aJlc );
    void onLine( wxListEvent& aEvent );
    void onCheck( wxListEvent& aEvent );
    void alternates();
    void findPart();
    int  pickedLine() const;

    VENDOR_HOST                 m_host;
    wxString                    m_server, m_token;
    nlohmann::json              m_lines = nlohmann::json::array();   ///< collected (bom.ts collect)
    std::map<std::string, nlohmann::json> m_parts;                   ///< "vendor:id" -> part or { error }
    std::optional<nlohmann::json> m_quote;                            ///< POST /api/parts/quote's answer
    nlohmann::json              m_answer;                             ///< VENDOR_BOM::BomJson

    wxSpinCtrl*   m_boards;
    wxStaticText* m_summary;
    wxStaticText* m_supply;
    wxListCtrl*   m_checks;
    wxListCtrl*   m_list;
    wxButton*     m_prices;
    wxButton*     m_quoteBtn;
    wxButton*     m_jlc;
    wxButton*     m_full;
    wxButton*     m_alt;
    wxButton*     m_find;
};


/// Tools > Part Libraries...: the saved part libraries (references to vendor parts) of the signed-in person and of
/// the project, their parts, and placing one.
class DIALOG_VENDOR_LIBRARIES : public DIALOG_SHIM
{
public:
    DIALOG_VENDOR_LIBRARIES( wxWindow* aParent, VENDOR_HOST aHost );

private:
    std::optional<nlohmann::json> call( const wxString& aMethod, const wxString& aPath,
                                        const nlohmann::json* aBody = nullptr );
    void loadLibraries( const std::string& aSelect = std::string() );
    void openLibrary( const std::string& aId );
    void showItems();
    void buttons();
    void onLibrary( wxListEvent& aEvent );
    void newLibrary();
    void renameLibrary();
    void deleteLibrary();
    void shareLibrary();
    void refreshLibrary();
    void exportLibrary();
    void addPart();
    void removeItem();
    void editNote();
    void placeItem();
    int  pickedItem() const;

    VENDOR_HOST    m_host;
    wxString       m_server, m_token;
    nlohmann::json m_libs = nlohmann::json::array();
    nlohmann::json m_lib;   ///< the open library (GET /api/libraries/{id}) or null

    wxListCtrl*   m_libList;
    wxListCtrl*   m_items;
    wxStaticText* m_note;
    wxButton*     m_new;
    wxButton*     m_rename;
    wxButton*     m_delete;
    wxButton*     m_share;
    wxButton*     m_refresh;
    wxButton*     m_export;
    wxButton*     m_add;
    wxButton*     m_remove;
    wxButton*     m_noteBtn;
    wxButton*     m_place;
};

#endif
