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
 * @file dialog_body_clearance.h
 * Inspect > 3D Body Clearance...: the parts' 3D bodies checked against each other and, on a rigid-flex board, the
 * board folded at its bend areas with the parts that meet each other or the board once folded; the Folded View page
 * draws the folded board, turned by Turn and Tilt.  The web editor's editor/pcbdialogs/body-clearance.ts, with the
 * geometry in the shared core (body_clearance.cpp).  Modeless, so the board can be edited and checked again.
 */

#ifndef DIALOG_BODY_CLEARANCE_H
#define DIALOG_BODY_CLEARANCE_H

#include <optional>
#include <set>
#include <vector>

#include <dialog_shim.h>
#include <kiid.h>

#include "body_clearance.h"

class PCB_EDIT_FRAME;
class wxListCtrl;
class wxNotebook;
class wxPanel;
class wxSpinCtrl;
class wxStaticText;
class wxTextCtrl;


class DIALOG_BODY_CLEARANCE : public DIALOG_SHIM
{
public:
    /// Open (or bring forward and re-run) the modeless dialog.
    static void Open( PCB_EDIT_FRAME* aFrame );

    ~DIALOG_BODY_CLEARANCE() override;

private:
    DIALOG_BODY_CLEARANCE( PCB_EDIT_FRAME* aFrame );

    void run();
    void drawFolded( wxDC& aDC );
    void brighten( bool aOn );

    PCB_EDIT_FRAME*                       m_frame;
    wxNotebook*                           m_book;
    wxTextCtrl*                           m_clearance;
    wxStaticText*                         m_status;
    wxListCtrl*                           m_list;
    wxSpinCtrl*                           m_yaw;
    wxSpinCtrl*                           m_pitch;
    wxPanel*                              m_picture;
    wxStaticText*                         m_foldNote;

    std::vector<ANALYSIS::BODY_PART>      m_parts;
    std::optional<ANALYSIS::FOLD_MODEL>   m_fold;
    std::vector<ANALYSIS::BODY_CLASH>     m_all;
    std::vector<ANALYSIS::BODY_CLASH>     m_folded;
    std::set<KIID>                        m_lit;   ///< footprints brightened for the clashes

    static DIALOG_BODY_CLEARANCE*         s_open;
};

#endif
