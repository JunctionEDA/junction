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
 * @file dialog_panelize.h
 * File > Fabrication Outputs > Panelize (Board Array)...: the desktop twin of the web editor's
 * pcbdialogs/panelize.ts, over the shared core in panelize.cpp.  The open board and any other boards added from
 * files, each as a block of columns by rows (yin-yang optional), the separation, rails, tabs, fiducials, tooling
 * holes and dimensions, a preview of the panel's outline, the panel checks, and Save Panel As.
 */

#ifndef DIALOG_PANELIZE_H
#define DIALOG_PANELIZE_H

#include <memory>
#include <string>
#include <vector>

#include <dialog_shim.h>
#include <nlohmann/json.hpp>

class BOARD;
class PCB_EDIT_FRAME;
class wxCheckBox;
class wxChoice;
class wxListCtrl;
class wxPanel;
class wxSpinCtrl;
class wxStaticText;
class wxTextCtrl;


class DIALOG_PANELIZE : public DIALOG_SHIM
{
public:
    DIALOG_PANELIZE( PCB_EDIT_FRAME* aFrame );
    ~DIALOG_PANELIZE() override;

private:
    struct ENTRY
    {
        std::string                                  name;
        std::string                                  path;   ///< empty: the open board
        std::unique_ptr<BOARD, void ( * )( BOARD* )> board{ nullptr, nullptr };
        int                                          nx = 2;
        int                                          ny = 2;
        bool                                         yinyang = false;
    };

    nlohmann::json options() const;
    void           refresh();
    void           fillBoards();
    void           selectEntry( int aIndex );
    void           addBoard();
    void           removeBoard();
    void           savePanel();
    void           paintPreview();

    PCB_EDIT_FRAME*     m_frame;
    std::vector<ENTRY>  m_entries;
    int                 m_selected = 0;
    wxListCtrl*         m_boards;
    wxSpinCtrl*         m_nx;
    wxSpinCtrl*         m_ny;
    wxCheckBox*         m_yinyang;
    wxChoice*           m_arrange;
    wxChoice*           m_separation;
    wxTextCtrl*         m_spacing;
    wxChoice*           m_rails;
    wxTextCtrl*         m_railWidth;
    wxTextCtrl*         m_tabWidth;
    wxSpinCtrl*         m_tabsPerEdge;
    wxChoice*           m_fiducials;
    wxCheckBox*         m_tooling;
    wxTextCtrl*         m_toolingDrill;
    wxCheckBox*         m_dimensions;
    wxTextCtrl*         m_mill;
    wxTextCtrl*         m_maxSize;
    wxTextCtrl*         m_name;
    wxPanel*            m_preview;
    wxStaticText*       m_summary;
    wxListCtrl*         m_checks;
    nlohmann::json      m_result;     ///< the last report and preview
    std::string         m_text;       ///< the last panel's file text
};

#endif // DIALOG_PANELIZE_H
