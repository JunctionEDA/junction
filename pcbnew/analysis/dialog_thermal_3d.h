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
 * @file dialog_thermal_3d.h
 * Inspect > 3D Thermal Simulation: the web editor's dialog (pcbdialogs/thermal3d.ts) on the desktop, running the
 * same kind "thermal3d" (thermal_3d.cpp) on the open board.
 */

#ifndef DIALOG_THERMAL_3D_H
#define DIALOG_THERMAL_3D_H

#include "dialog_board_analysis.h"
#include "thermal_3d.h"

class THERMAL_VIEW_PANEL;
class wxStaticText;

class DIALOG_THERMAL_3D : public DIALOG_BOARD_ANALYSIS
{
public:
    DIALOG_THERMAL_3D( PCB_EDIT_FRAME* aFrame );

protected:
    std::function<void()> prepareRun( wxString& aError ) override;
    void showResult() override;
    void restyle() override;

private:
    enum MODE { SOLVE, SWEEP, VTK };

    nlohmann::json request() const;
    void           showCoupling();
    void           whatIf();
    void           saveReport();

    wxTextCtrl* m_powers;
    wxTextCtrl* m_rails;
    wxCheckBox* m_couple;
    wxTextCtrl* m_ambient;
    wxTextCtrl* m_airflow;
    wxChoice*   m_flowDir;
    wxChoice*   m_orientation;
    wxTextCtrl* m_heatsinks;
    wxCheckBox* m_coldPlate;
    wxChoice*   m_plateSide;
    wxTextCtrl* m_plateTemp;
    wxTextCtrl* m_clamps;
    wxTextCtrl* m_insulate;
    wxChoice*   m_resolution;
    wxChoice*   m_bodies;
    wxTextCtrl* m_heights;
    wxTextCtrl* m_limits;
    wxTextCtrl* m_boardMax;
    wxChoice*   m_layer;

    wxListCtrl*         m_partList;
    THERMAL_VIEW_PANEL* m_view;
    wxListCtrl*         m_couplingList;
    wxTextCtrl*         m_whatIf;
    wxStaticText*       m_whatIfOut;
    wxChoice*           m_sweepParam;
    wxTextCtrl*         m_sweepValues;
    wxListCtrl*         m_sweepList;

    MODE                                   m_mode = SOLVE;
    nlohmann::json                         m_request;
    std::unique_ptr<ANALYSIS::THERMAL3D_INPUT> m_input;
    nlohmann::json                         m_res;      ///< the last full solve
    nlohmann::json                         m_extra;    ///< the last sweep or VTK answer
    std::vector<ANALYSIS::LAYER_MAP>       m_maps;
    wxString                               m_vtkPath;
};

#endif
