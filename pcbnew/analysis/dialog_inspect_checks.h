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
 * @file dialog_inspect_checks.h
 * The desktop's dialogs for the web editor's Inspect checks, laid out as the web's:
 *   Inspect > Manufacturing Checks...  the fab's minimums and rules (DFM) and the assembly checks (DFA)
 *   Inspect > Clearance Matrix...      net class to net class clearances, written as custom rules
 *   Inspect > Off-Grid Items...        what is off the grid, and the fix
 *   Inspect > Reliability Analysis...  the parts-count FIT / MTBF prediction
 * The checks themselves are the shared C++ core's (fab_rules, dfa, off_grid, reliability), which the web editor's
 * engine runs too.
 */

#ifndef DIALOG_INSPECT_CHECKS_H
#define DIALOG_INSPECT_CHECKS_H

#include <memory>
#include <string>
#include <vector>

#include "dialog_board_analysis.h"
#include "dfa.h"
#include "fab_rules.h"
#include "off_grid.h"
#include "reliability.h"
#include <wx/stattext.h>

class WX_GRID;


class DIALOG_MANUFACTURING_CHECKS : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_MANUFACTURING_CHECKS( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    void drawFab();
    void applyFab();

    wxChoice*     m_fab;
    wxListCtrl*   m_caps;
    wxStaticText* m_fabNote;
    wxStaticText* m_tight;
    wxTextCtrl*   m_preview;
    wxCheckBox*   m_asmRule;
    wxTextCtrl*   m_spacing;
    wxTextCtrl*   m_edge;
    wxCheckBox*   m_viaInPad;
    wxCheckBox*   m_tombstone;
    wxCheckBox*   m_fiducials;
    wxCheckBox*   m_twoSided;
    wxListCtrl*   m_findList;

    const ANALYSIS::FAB_PROCESS*          m_proc = nullptr;
    std::vector<ANALYSIS::DFA_FINDING>    m_found;
    bool                                  m_ran = false;
    int                                   m_selected = -1;
};


class DIALOG_OFF_GRID : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_OFF_GRID( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    ANALYSIS::OFF_GRID_OPTIONS options();
    void fix( bool aAll );
    void exportCsv();

    wxTextCtrl* m_gridX;
    wxTextCtrl* m_gridY;
    wxTextCtrl* m_tol;
    wxCheckBox* m_fps;
    wxCheckBox* m_vias;
    wxCheckBox* m_tracks;
    wxCheckBox* m_gfx;
    wxListCtrl* m_rowList;

    ANALYSIS::OFF_GRID_REPORT m_rep;
    bool                      m_ran = false;
};


class DIALOG_RELIABILITY : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_RELIABILITY( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override {}

private:
    void exportCsv();

    wxTextCtrl* m_ambient;
    wxChoice*   m_env;
    wxTextCtrl* m_years;
    wxTextCtrl* m_target;
    wxListCtrl* m_classList;
    wxListCtrl* m_partList;

    std::unique_ptr<ANALYSIS::REL_RESULT> m_res;
};


/// Inspect > Clearance Matrix...: one grid of net class pairs; Save writes the custom rules.
class DIALOG_CLEARANCE_MATRIX : public DIALOG_SHIM
{
public:
    DIALOG_CLEARANCE_MATRIX( PCB_EDIT_FRAME* aFrame );

    bool TransferDataFromWindow() override;

private:
    PCB_EDIT_FRAME*          m_frame;
    WX_GRID*                 m_grid;
    std::vector<std::string> m_classes;
    std::string              m_dru;
};


namespace ANALYSIS
{
/// The board's custom rules file text ("" when there is none yet).
std::string ReadRulesFile( PCB_EDIT_FRAME* aFrame );
/// Write the custom rules file, reload the rules and mark the board changed; false (with aError) when it cannot.
bool WriteRulesFile( PCB_EDIT_FRAME* aFrame, const std::string& aText, wxString& aError );
}

#endif
