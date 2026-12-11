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
 * @file dialog_requirements.h
 * Inspect > Requirements...: the online project's requirements (server/src/lifecycle.rs keeps them) with their
 * links to parts, nets, rules, documents and measurements, as the web editor's (editor/pcbdialogs/lifecycle.ts
 * openRequirements): add, edit, link the selection, delete, import and export CSV.  Picking a requirement selects
 * the parts it is linked to.
 */

#ifndef DIALOG_REQUIREMENTS_H
#define DIALOG_REQUIREMENTS_H

#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include <dialog_shim.h>
#include <nlohmann/json.hpp>

class wxButton;
class wxListCtrl;
class wxStaticText;


namespace ANALYSIS
{

struct REQ_ROW
{
    std::optional<std::string> key, text, status, verification;
    std::string                title;
};

/// A requirements CSV (a header row with a title column; key, text, status, verification optional, any order),
/// as Import CSV... and the MCP requirements tool read it (lifecycle-csv.ts parseRequirementsCsv).
std::vector<REQ_ROW> ParseRequirementsCsv( const std::string& aText, std::string& aError );
/// The requirements as Export as CSV... writes them.
std::string RequirementsCsv( const nlohmann::json& aRows );

} // namespace ANALYSIS


/// What the editor that opens the dialog does for it: the references of the selected parts (Link Selection), and
/// showing the parts a requirement is linked to (an empty set clears).
struct REQUIREMENTS_HOST
{
    std::function<std::vector<wxString>()>              selectedRefs;
    std::function<void( const std::set<wxString>& )>   showRefs;

    /// Design assertions (the board editor only; pcbnew/analysis/design_assertions.cpp).  Given
    /// { assertions: [ {id, key, text} ] } or { parse: text }, the engine's answer; empty where there is no board.
    std::function<nlohmann::json( const nlohmann::json& )> runAssertions;
    /// Show what a result line is about: the board items by id, and the place (mm), when it has one.
    std::function<void( const std::vector<std::string>&, const std::optional<std::pair<double, double>>& )> showItems;
};


namespace ANALYSIS
{

/// The requirements of an online project that carry an assertion: [ {id, key, text, was?} ] (a REST call: blocking).
nlohmann::json FetchAssertions( const wxString& aProjectId, wxString* aError = nullptr );
/// Keep what the engine measured ({results: [...]}) with the requirements (a REST call: blocking; best effort).
void KeepAssertionResults( const wxString& aProjectId, const wxString& aDocId, const nlohmann::json& aRun );

/// Measure the assertions of every requirement of an online project with aRun and keep the outcome on the server
/// (POST /api/projects/{id}/requirements/results).  Returns the engine's answer ({results, passed, failed}), or
/// null when the project has no assertions or the server could not be reached.  aQuiet: no message boxes (after a
/// save).  Blocking: call it off the UI thread or behind a busy cursor.
nlohmann::json RunProjectAssertions( const wxString& aProjectId, const wxString& aDocId,
                                     const std::function<nlohmann::json( const nlohmann::json& )>& aRun,
                                     wxString* aError = nullptr );

} // namespace ANALYSIS


/// Inspect > Requirements... of the board and the schematic editor.
class DIALOG_REQUIREMENTS : public DIALOG_SHIM
{
public:
    DIALOG_REQUIREMENTS( wxWindow* aParent, const wxString& aProjectId, REQUIREMENTS_HOST aHost );

private:
    std::optional<nlohmann::json> call( const wxString& aMethod, const wxString& aPath,
                                        const nlohmann::json* aBody = nullptr );
    void load();
    void buttons();
    void edit( const nlohmann::json* aRow );
    void linkSelection();
    void highlight( const nlohmann::json& aRow );
    void importCsv();
    void exportCsv();
    void runAssertions();
    void showDetail();

    REQUIREMENTS_HOST m_host;
    wxString        m_projectId;
    wxString        m_server, m_token;
    nlohmann::json  m_rows = nlohmann::json::array();
    int             m_picked = -1;

    wxListCtrl*   m_list;
    wxStaticText* m_summary;
    wxButton*     m_add;
    wxButton*     m_edit;
    wxButton*     m_link;
    wxButton*     m_delete;
    wxButton*     m_import;
    wxButton*     m_export;
    wxButton*     m_run;
    wxListCtrl*   m_detail;
    /// requirement id -> the engine's lines of the last Run Assertions here (they carry the items and the place)
    std::map<long long, nlohmann::json> m_fresh;
};

#endif
