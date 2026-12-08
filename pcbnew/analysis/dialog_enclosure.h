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
 * @file dialog_enclosure.h
 * Tools > Enclosure from Board...: the desktop twin of the web editor's dialog (pcbdialogs/enclosure.ts).  The plan
 * is enclosure.cpp's; this dialog shows it (a top view and a side section), lets the person change the numbers and
 * leave out openings, and writes the base and lid as STEP or STL (enclosure_occ.cpp).
 */

#ifndef DIALOG_ENCLOSURE_H
#define DIALOG_ENCLOSURE_H

#include <set>
#include <string>
#include <vector>

#include <dialog_shim.h>

#include "enclosure.h"

class PCB_EDIT_FRAME;
class wxCheckBox;
class wxCheckListBox;
class wxChoice;
class wxPanel;
class wxStaticText;
class wxTextCtrl;


class DIALOG_ENCLOSURE : public DIALOG_SHIM
{
public:
    DIALOG_ENCLOSURE( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_ENCLOSURE() override;

private:
    ANALYSIS::ENCLOSURE_OPTIONS options() const;
    void                        refresh();
    void                        paintTop( wxPanel* aPanel );
    void                        paintSide( wxPanel* aPanel );
    void                        exportStep();
    void                        exportStl();

    PCB_EDIT_FRAME*          m_frame;
    wxTextCtrl*              m_wall;
    wxTextCtrl*              m_floor;
    wxTextCtrl*              m_gap;
    wxTextCtrl*              m_above;
    wxTextCtrl*              m_below;
    wxTextCtrl*              m_standoff;
    wxChoice*                m_screw;
    wxCheckBox*              m_lip;
    wxTextCtrl*              m_lipHeight;
    wxCheckBox*              m_lidScrews;
    wxCheckBox*              m_openings;
    wxTextCtrl*              m_openingClearance;
    wxCheckBox*              m_vents;
    wxCheckListBox*          m_openingList;
    wxPanel*                 m_top;
    wxPanel*                 m_side;
    wxStaticText*            m_summary;
    std::vector<std::string> m_openingRefs;
    std::set<std::string>    m_skip;
    ANALYSIS::ENCLOSURE_PLAN m_plan;
};

#endif
