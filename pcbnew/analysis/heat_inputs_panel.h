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

#ifndef HEAT_INPUTS_PANEL_H
#define HEAT_INPUTS_PANEL_H

/**
 * The inputs the analysis dialogs fill in from the design (design_inputs.cpp) instead of asking for them, the parts'
 * datasheets read for their power facts in the background.
 *
 * DATASHEET_FACTS_JOB fetches each datasheet PDF (the parts' Datasheet fields) on a thread, reads it with
 * DATASHEET::DatasheetPowerJson and keeps the facts in the user cache folder by address, then hands them, by
 * reference designator, to its owner on the main thread.
 *
 * HEAT_INPUTS_PANEL is the Thermal Map's and the 3D Thermal Simulation's "Heat sources" and "Rail currents": a grid
 * of each part's power and limit with where it came from, and one of the rails' currents; every number can be typed
 * over and a typed number is kept while the program runs.
 */

#include <functional>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>
#include <wx/string.h>

class BOARD;
class WX_GRID;
class wxEvtHandler;
class wxSizer;
class wxStaticText;
class wxWindow;

namespace ANALYSIS
{

class DATASHEET_FACTS_JOB
{
public:
    using DONE = std::function<void( const nlohmann::json& aFactsByRef, const std::vector<std::string>& aRead,
                                     const std::vector<std::string>& aFailed )>;

    /// Reads the datasheets (design_inputs' "datasheets" list); aDone runs on aOwner's thread unless cancelled first.
    static std::shared_ptr<DATASHEET_FACTS_JOB> Start( wxEvtHandler* aOwner, const nlohmann::json& aDatasheets, DONE aDone );

    /// The facts already known (from this run or the cache folder), without the network.
    static nlohmann::json Known( const nlohmann::json& aDatasheets, std::vector<std::string>* aMissing = nullptr );

    /// The owner is going away: nothing is handed back.
    void Cancel();

    ~DATASHEET_FACTS_JOB();

private:
    struct STATE;
    std::shared_ptr<STATE> m_state;
};


/// design_inputs on the board, with the datasheet facts given ({} for none).
nlohmann::json BoardDesignInputs( BOARD* aBoard, const nlohmann::json& aFacts, const nlohmann::json& aRequest = nlohmann::json::object() );

/// One line on how the datasheets fared, for a dialog.
wxString DatasheetsLine( size_t aTotal, const std::vector<std::string>& aRead, const std::vector<std::string>& aFailed, bool aReading );


class HEAT_INPUTS_PANEL
{
public:
    /**
     * @param aPartsParent, aPartsSizer  where the heat sources grid, the selected part's story and the datasheets' line go
     * @param aRailsParent, aRailsSizer  where the rail currents grid goes
     * @param aFocus  shows a place on the board (a part when it is selected)
     */
    HEAT_INPUTS_PANEL( wxEvtHandler* aOwner, BOARD* aBoard, wxWindow* aPartsParent, wxSizer* aPartsSizer, wxWindow* aRailsParent,
                       wxSizer* aRailsSizer, std::function<void( double, double )> aFocus );
    ~HEAT_INPUTS_PANEL();

    /// Whether the design has been read (before that the analysis works the numbers out itself).
    bool Ready() const { return m_inputs.is_object() && m_inputs.contains( "parts" ); }

    /// The grids as the request's "powers" (W), "limits" (C), "rails" ({net: {current, loads, source, volts}}) and "theta_jb".
    nlohmann::json Powers() const;
    nlohmann::json Limits() const;
    nlohmann::json Rails() const;
    nlohmann::json ThetaJb() const;

    /// Where a part's power came from, for a result list.
    wxString From( const std::string& aRef ) const;

private:
    void fill();
    void edited( int aGrid, int aRow, int aCol );

    BOARD*                               m_board;
    WX_GRID*                             m_parts;
    WX_GRID*                             m_rails;
    wxStaticText*                        m_why;
    wxStaticText*                        m_sheets;
    std::function<void( double, double )> m_focus;
    nlohmann::json                       m_inputs;
    std::vector<std::string>             m_read, m_failed;
    std::shared_ptr<DATASHEET_FACTS_JOB> m_job;
};

} // namespace ANALYSIS

#endif // HEAT_INPUTS_PANEL_H
