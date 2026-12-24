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
 * @file dialog_layout_reuse.h
 * Tools > Reuse Past Layout...: the desktop twin of the web editor's dialog (pcbdialogs/layout-reuse.ts).  It finds
 * the chip on the person's other online boards (GET /api/layout-reuse/search), on board files they pick and on this
 * board, shows each candidate's cluster as it would land here, and applies the chosen one as one undoable commit.
 * The matching and the plan are layout_reuse.cpp's (analysis kind "layout_reuse").
 */

#ifndef DIALOG_LAYOUT_REUSE_H
#define DIALOG_LAYOUT_REUSE_H

#include <string>
#include <vector>

#include <dialog_shim.h>
#include <nlohmann/json.hpp>

class PCB_EDIT_FRAME;
class wxButton;
class wxCheckBox;
class wxChoice;
class wxListCtrl;
class wxPanel;
class wxStaticText;
class wxTextCtrl;


class DIALOG_LAYOUT_REUSE : public DIALOG_SHIM
{
public:
    DIALOG_LAYOUT_REUSE( PCB_EDIT_FRAME* aFrame, const wxString& aAnchor, const wxString& aProjectId,
                         const wxString& aDocId );

private:
    void search();
    void addFiles();
    void showCandidate();
    void paintPreview();
    void apply();
    std::string anchorRef() const;

    PCB_EDIT_FRAME*          m_frame;
    wxString                 m_projectId;
    wxString                 m_docId;
    wxChoice*                m_anchor;
    wxCheckBox*              m_online;
    wxCheckBox*              m_self;
    wxCheckBox*              m_routing;
    wxTextCtrl*              m_radius;
    wxButton*                m_files;
    wxButton*                m_search;
    wxListCtrl*              m_list;
    wxPanel*                 m_preview;
    wxStaticText*            m_details;
    wxButton*                m_apply;
    std::vector<std::string> m_refs;
    nlohmann::json           m_sources = nlohmann::json::array();   ///< board files picked: { name, pcb }
    nlohmann::json           m_answer;
    int                      m_pick = -1;
};

#endif
