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
 * @file dialog_constraint_manager.h
 * Inspect > Constraint Manager... (and Route > Tune Match Group...'s groups): every rule of the board in one
 * spreadsheet, as Cadence's Constraint Manager shows them, with the measured value beside each constraint.  Laid
 * out as the web editor's (editor/pcbdialogs/constraint-manager.ts).
 *
 * Worksheets: Physical, Spacing, Electrical, Topology, Match Groups.  Rows: net classes, net chains, differential
 * pairs, nets.  An empty cell shows what applies there now (the net class's value) greyed.  Net class widths,
 * clearances, via sizes and gaps are the project's net classes; the rest is constraint_model.h's model, saved as
 * KiCad custom rules in a marked block of the .kicad_dru.  The dialog is modeless: the board stays usable.
 */

#ifndef DIALOG_CONSTRAINT_MANAGER_H
#define DIALOG_CONSTRAINT_MANAGER_H

#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include <dialog_shim.h>

#include "constraint_model.h"

class PCB_EDIT_FRAME;
class WX_GRID;
class wxButton;
class wxCheckBox;
class wxChoice;
class wxListCtrl;
class wxNotebook;
class wxStaticText;
class wxTextCtrl;


namespace ANALYSIS
{
namespace CM
{
/// The group Route > Tune Match Group should tune next (set by the Constraint Manager's Tune Group button).
extern std::string g_tuneGroupRequest;
/// What the last Tune Match Group did (shown under Tune Group).
extern std::string g_tuneReport;
} // namespace CM
} // namespace ANALYSIS


class DIALOG_CONSTRAINT_MANAGER : public DIALOG_SHIM
{
public:
    /// Open (or bring forward) the modeless Constraint Manager; aGroups opens the Match Groups page.
    static void Open( PCB_EDIT_FRAME* aFrame, bool aGroups = false );

    ~DIALOG_CONSTRAINT_MANAGER() override;

    /// Measure the board again (after an edit or a tune).
    void Remeasure();

    struct ROW
    {
        std::string              kind, name, label;   ///< kind "" is a section heading
        std::vector<std::string> nets;
        ANALYSIS::CM::ACTUAL     actual;
        bool                     hasActual = false;
    };

    struct CELL
    {
        wxString text, hint, why;
        int      state = 0;   ///< 0 editable, 1 n/a, 2 actual, 3 actual ok, 4 actual failed, 5 text
    };

    struct COL
    {
        wxString                                                   title;
        std::function<CELL( const ROW& )>                          show;
        std::function<bool( const ROW&, const wxString& )>         set;   ///< empty for a read-only column
        std::vector<wxString>                                      choices;
    };

    struct SHEET
    {
        WX_GRID*                 grid = nullptr;
        std::vector<COL>         cols;
        std::vector<std::string> kinds;
        std::vector<ROW>         rows;   ///< as shown, headings included
    };

private:
    DIALOG_CONSTRAINT_MANAGER( PCB_EDIT_FRAME* aFrame, bool aGroups );

    // model access
    ANALYSIS::CM::OBJECT*       find( const std::string& aKind, const std::string& aName );
    ANALYSIS::CM::OBJECT&       obj( const std::string& aKind, const std::string& aName );
    std::vector<ROW>            rowsOf( const std::string& aKind ) const;
    std::optional<int>          inherit( const ROW& aRow, const std::string& aKey ) const;

    // units
    wxString           len( double aMm ) const;
    std::optional<double> parseLen( const wxString& aText, bool& aBad ) const;
    wxString           shown( double v, const std::string& aUnit ) const;
    wxString           valText( const std::optional<double>& v, const std::string& aUnit ) const;

    void buildSheets();
    void fill( SHEET& aSheet );
    void fillAll();
    void onCellChanged( SHEET& aSheet, int aRow, int aCol );

    void buildGroups( wxWindow* aParent );
    void drawGroups();
    void pickMembers( ANALYSIS::CM::GROUP& aGroup );
    void newGroup();

    bool save();
    void touch() { m_dirty = true; }

    PCB_EDIT_FRAME*                                     m_frame;
    bool                                                m_dirty = false;
    std::string                                         m_dru;
    ANALYSIS::CM::MODEL                                 m_model;
    ANALYSIS::CM::ACTUALS                               m_actuals;
    std::vector<std::string>                            m_classNames;
    std::map<std::string, std::map<std::string, std::optional<int>>> m_classes;   ///< net class values (IU)
    std::map<std::string, std::map<std::string, std::optional<int>>> m_classesWas;
    std::map<std::string, int>                          m_currentBad;
    bool                                                m_currentDone = false;

    wxString        m_filter;
    bool            m_onlySet = false;
    std::set<std::string> m_collapsed;

    wxNotebook*     m_book = nullptr;
    std::vector<SHEET> m_sheets;
    wxStaticText*   m_why = nullptr;

    int             m_curGroup = 0;
    wxListCtrl*     m_groupList = nullptr;
    wxTextCtrl*     m_gName = nullptr;
    wxChoice*       m_gUnit = nullptr;
    wxTextCtrl*     m_gTol = nullptr;
    wxChoice*       m_gTarget = nullptr;
    wxTextCtrl*     m_gValue = nullptr;
    wxListCtrl*     m_memberList = nullptr;
    wxButton*       m_gMembers = nullptr;
    wxButton*       m_gDelete = nullptr;
    wxButton*       m_gTune = nullptr;
    wxStaticText*   m_gNote = nullptr;
    wxStaticText*   m_gReport = nullptr;
    bool            m_drawing = false;

    static DIALOG_CONSTRAINT_MANAGER* s_open;
};

#endif
