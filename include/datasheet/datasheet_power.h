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

#pragma once

/**
 * What a datasheet says about a part's power and heat, read from its tables so that the thermal, power integrity
 * and DDR dialogs need nothing typed: the supply current in its active and standby modes, the thermal resistances
 * of the package on the board (the column of the package the footprint is), the junction's limit, a regulator's
 * output current, feedback voltage and efficiency, and a DRAM's IDD currents and speed grades.  Every figure keeps
 * the page it came from.  The board's power budget (pcbnew/analysis/design_inputs.cpp) turns these into watts.
 */

#include <datasheet/pdf_text.h>

#include <cmath>
#include <map>
#include <string>
#include <vector>

#include <nlohmann/json_fwd.hpp>

namespace DATASHEET
{

/// One row of a table: min / typ / max in SI units (A, W, K/W, C, V, ratio), its label and the page (1-based).
struct POWER_ROW
{
    double      min = NAN, typ = NAN, max = NAN;
    int         page = 0;
    std::string label;     ///< the row's parameter text (and the table's caption when the row has none)
    std::string column;    ///< for a table with a column per package or speed grade: the heading of the one taken

    bool   has() const { return !std::isnan( min ) || !std::isnan( typ ) || !std::isnan( max ); }
    /// The typical value, else the maximum, else the minimum.
    double best() const { return !std::isnan( typ ) ? typ : !std::isnan( max ) ? max : min; }
    double upper() const { return !std::isnan( max ) ? max : !std::isnan( typ ) ? typ : min; }
};

struct POWER_FACTS
{
    std::string            part;              ///< the part number the document leads with
    int                    pages = 0;
    std::vector<POWER_ROW> active;            ///< supply currents while working (A)
    std::vector<POWER_ROW> standby;           ///< shutdown, sleep, standby, quiescent currents (A)
    POWER_ROW              iq;                ///< a regulator's quiescent (ground) current (A)
    POWER_ROW              thetaJa, thetaJb, thetaJcTop, psiJt, psiJb;   ///< K/W
    POWER_ROW              tjMax;             ///< the junction's operating limit (C)
    POWER_ROW              power;             ///< a power dissipation rating (W)
    POWER_ROW              iout;              ///< a regulator's output current (A)
    POWER_ROW              vfb;               ///< feedback / reference voltage (V)
    POWER_ROW              vout;              ///< a fixed regulator's output voltage (V)
    POWER_ROW              vf;                ///< a diode's or LED's forward voltage (V)
    double                 efficiency = NAN;  ///< a converter's efficiency (0..1), from "up to 95 %" less a margin
    int                    efficiencyPage = 0;
    std::map<std::string, double>    speedGrades;   ///< DRAM: "-107" -> 1866 (MT/s)
    std::map<std::string, POWER_ROW> idd;           ///< DRAM: "IDD0", "IDD4R" ... (A), the part's grade and width
    std::vector<std::string>         notes;
};

/// Hints that pick the right column or row: the part number (its speed grade, TI's package letters), the footprint
/// name and its pad count (the package's column of a thermal table).
struct POWER_HINTS
{
    std::string mpn;
    std::string footprint;
    int         pins = 0;
};

POWER_FACTS ReadPowerFacts( const PDF_TEXT& aText, const POWER_HINTS& aHints );

nlohmann::json PowerFactsJson( const POWER_FACTS& aFacts );

/// { op: "power", mpn, footprint, pins } on the PDF's bytes: PowerFactsJson of ReadPowerFacts.
nlohmann::json DatasheetPowerJson( const nlohmann::json& aRequest, const std::string& aPdfBytes );

} // namespace DATASHEET
