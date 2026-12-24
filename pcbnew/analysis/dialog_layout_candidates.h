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
 * @file dialog_layout_candidates.h
 * Tools > Layout Candidates...: the desktop twin of the web editor's dialog (pcbdialogs/layout-candidates.ts).  Auto
 * Place run several ways, each scored and listed best first; the picked candidate is drawn beside the board as it
 * stands.  One can be applied (one undo step) and, for an online project, the ticked ones saved as branches (each
 * starts with that placement as its first edit).  The placements, scores and drawings are layout_candidates.cpp's
 * (analysis kind "layout_candidates").
 */

#ifndef DIALOG_LAYOUT_CANDIDATES_H
#define DIALOG_LAYOUT_CANDIDATES_H

#include <map>
#include <string>
#include <vector>

#include <dialog_shim.h>
#include <nlohmann/json.hpp>

class PCB_EDIT_FRAME;
class wxButton;
class wxChoice;
class wxDC;
class wxListCtrl;
class wxPanel;
class wxSpinCtrl;
class wxStaticText;
class wxTextCtrl;


class DIALOG_LAYOUT_CANDIDATES : public DIALOG_SHIM
{
public:
    DIALOG_LAYOUT_CANDIDATES( PCB_EDIT_FRAME* aFrame, std::vector<std::string> aSelectedRefs, const wxString& aProjectId,
                              const wxString& aDocId );

private:
    void generate();
    void fill();
    void buttons();
    void apply();
    void saveBranches();
    void openBranch();
    void paint( wxPanel* aPanel, const nlohmann::json& aPreview );
    const nlohmann::json* picked() const;

    PCB_EDIT_FRAME*          m_frame;
    std::vector<std::string> m_selected;
    wxString                 m_projectId, m_docId;
    wxChoice*                m_scope;
    wxSpinCtrl*              m_count;
    wxSpinCtrl*              m_seed;
    wxTextCtrl*              m_spacing;
    wxTextCtrl*              m_weights[4];
    wxListCtrl*              m_list;
    wxPanel*                 m_now;
    wxPanel*                 m_cand;
    wxStaticText*            m_candLabel;
    wxStaticText*            m_status;
    wxButton*                m_generate;
    wxButton*                m_apply;
    wxButton*                m_branches;
    wxButton*                m_open;
    nlohmann::json           m_answer;
    int                      m_pick = -1;
    std::map<std::string, std::string> m_branchOf;   ///< candidate name -> the branch's project id
};

#endif
