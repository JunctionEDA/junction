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
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#pragma once

/**
 * The schematic's side of the net-state solver (common/analysis/net_states.h): the input for one net, built from the
 * schematic's connectivity.
 *
 *  - the pins on the net (every sheet), with their electrical types, the part's class (SIM_MODEL_ESTIMATE::Classify)
 *    and whether a pin is an MCU GPIO or has an analog function (by its name);
 *  - each pin's I/O supply: the voltage of the rail on its part's power pins;
 *  - the resistors from the net (their values parsed from the Value field: 4k7, 10k, 1M, 470R) and the capacitors;
 *  - the rails: power symbols (their value or net name), DC voltage sources to ground, and the outputs of the
 *    regulators whose estimated model knows their output voltage (SIM_MODEL_ESTIMATE, from the datasheet or value);
 *  - facts from the datasheets map (the one jx_sim takes: ref -> power facts json); an optional "io" object in it
 *    ({ voh, vol, vih, vil, pull_up, pull_down, drive, analog_min, analog_max }, each a number or a row
 *    { min, typ, max, page }) gives the I/O figures, and the solver takes typical values of the pin's kind for the rest.
 */

#include <analysis/net_states.h>

#include <wx/string.h>

#include <nlohmann/json_fwd.hpp>

class SCHEMATIC;


class SIM_NET_STATES_SCH
{
public:
    /**
     * The solver's input for a net.
     *
     * @param aNet a net name as the schematic names it ("/SDA", "+3V3", "Net-(R1-Pad2)"), its SPICE spelling, or a pin
     *             "U1:12" (the net that pin is on).
     * @param aDatasheets ref -> datasheet facts (nullptr: none).
     * @param aError why there is no input (no such net).
     * @return false when the net is not found.
     */
    static bool Input( SCHEMATIC& aSchematic, const wxString& aNet, const nlohmann::json* aDatasheets,
                       NET_STATE_INPUT* aInput, wxString* aError );

    /// Input() then NET_STATES::Analyze(); the answer as NET_STATES::ToJson() writes it, or { error }.
    static nlohmann::json AnalyzeJson( SCHEMATIC& aSchematic, const wxString& aNet, const nlohmann::json* aDatasheets,
                                       double aMeasured = NAN );

    /// A resistance or capacitance written in a value: "4k7", "10k", "470R", "1M", "100nF", "4.7u".  NAN if none.
    static double ValueOf( const std::string& aText );

    /// KiCad's pin type name for net_states ("bidirectional", "open_collector", ...).
    static std::string PinTypeName( int aType );
};
