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
 * @file dialog_tools_menu.h
 * The Tools menu's Junction dialogs, the desktop twins of the web editor's:
 *
 *   Tools > Testpoint Manager...                 testpoints.cpp (pcbdialogs/testpoints.ts)
 *   Tools > Optimize Pin and Gate Swaps...       pin_swap.cpp (pcbdialogs/pin-swaps.ts)
 *   Tools > External Plugins > Auto Place Footprints...   autoplace.cpp (router/placeui.ts)
 */

#ifndef DIALOG_TOOLS_MENU_H
#define DIALOG_TOOLS_MENU_H

#include <set>
#include <string>
#include <vector>

#include <dialog_shim.h>

#include "autoplace.h"
#include "pin_swap.h"
#include "testpoints.h"

class PCB_EDIT_FRAME;
class wxCheckBox;
class wxCheckListBox;
class wxChoice;
class wxListCtrl;
class wxSpinCtrl;
class wxStaticText;
class wxTextCtrl;


/// Tools > Testpoint Manager...
class DIALOG_TESTPOINT_MANAGER : public DIALOG_SHIM
{
public:
    DIALOG_TESTPOINT_MANAGER( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_TESTPOINT_MANAGER() override;

private:
    ANALYSIS::TESTPOINT_RULES rules() const;
    void                      refresh();
    void                      assign();
    void                      clear();
    void                      exportCsv();

    PCB_EDIT_FRAME*            m_frame;
    wxChoice*                  m_side;
    wxTextCtrl*                m_minSize;
    wxTextCtrl*                m_pitch;
    wxTextCtrl*                m_edge;
    wxTextCtrl*                m_part;
    wxCheckBox*                m_smd;
    wxCheckBox*                m_single;
    wxStaticText*              m_summary;
    wxListCtrl*                m_list;
    ANALYSIS::TESTPOINT_REPORT m_report;
};


/// Tools > Optimize Pin and Gate Swaps...
class DIALOG_PIN_SWAPS : public DIALOG_SHIM
{
public:
    DIALOG_PIN_SWAPS( PCB_EDIT_FRAME* aFrame );

    bool TransferDataFromWindow() override;

    /// How many pads changed net when the dialog closed with Apply Swaps.
    int Applied() const { return m_applied; }

private:
    void preview();

    PCB_EDIT_FRAME*          m_frame;
    std::vector<std::string> m_ids;   ///< the swappable footprints, in the list's order
    wxCheckListBox*          m_parts;
    wxCheckBox*              m_pins;
    wxCheckBox*              m_gates;
    wxStaticText*            m_summary;
    wxListCtrl*              m_notes;
    wxListCtrl*              m_moves;
    ANALYSIS::SWAP_RESULT    m_plan;
    int                      m_applied = 0;
};


/// Tools > External Plugins > Auto Place Footprints...
class DIALOG_AUTOPLACE : public DIALOG_SHIM
{
public:
    DIALOG_AUTOPLACE( PCB_EDIT_FRAME* aFrame );

    bool TransferDataFromWindow() override;

private:
    PCB_EDIT_FRAME*          m_frame;
    std::vector<std::string> m_all, m_selected;
    wxChoice*                m_scope;
    wxTextCtrl*              m_spacing;
    wxSpinCtrl*              m_candidates;
};


/// The ranked candidates of Auto Place Footprints: the chosen one is placed as one undo step.
class DIALOG_PLACE_CANDIDATES : public DIALOG_SHIM
{
public:
    DIALOG_PLACE_CANDIDATES( PCB_EDIT_FRAME* aFrame, std::vector<ANALYSIS::PLACE_CANDIDATE> aList );

    bool TransferDataFromWindow() override;

private:
    PCB_EDIT_FRAME*                        m_frame;
    std::vector<ANALYSIS::PLACE_CANDIDATE> m_list;
    wxListCtrl*                            m_table;
};


namespace ANALYSIS
{

/// Move the footprints to the placements as one commit; how many moved.
int ApplyPlacements( PCB_EDIT_FRAME* aFrame, const std::vector<PLACEMENT>& aPlacements );

/// "Auto place: 12 footprints moved in 4 groups, 230 mm of connections left to route"
std::string PlaceSummaryText( int aMoved, const PLACE_RESULT& aResult );

} // namespace ANALYSIS

#endif
