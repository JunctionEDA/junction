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

#ifndef DESIGN_INPUTS_H
#define DESIGN_INPUTS_H

/**
 * The inputs the thermal, power integrity and DDR analyses would otherwise ask for, worked out from the board:
 * each part's supply current and power (its Power or Current field, else what its datasheet's tables say, else a
 * regulator's loss from what it delivers, an LED's from its resistor, a termination's from the bus, else a typical
 * figure for its kind), each supply rail's voltage (its name, else the regulator's feedback divider), source and
 * load currents walked up through the regulators and fuses to the connector, each part's junction limit and
 * junction-to-board resistance from its datasheet, and a DDR bus's family, data rate (the memory's speed grade and
 * the controller's limit), controller and memories.  Every figure says where it came from.
 *
 * kind "design_inputs" (analysis_json.cpp).  The datasheets are read by the caller (they need the network) with
 * DATASHEET::DatasheetPowerJson and passed in as facts {ref: facts}; the answer lists the ones worth reading.
 */

#include "board_physics.h"

#include <nlohmann/json.hpp>

namespace ANALYSIS
{

struct DI_PART
{
    std::string ref, value, mpn, kind;   ///< kind: fpga, mcu, dram, regulator, ldo, buck, vtt, led, resistor, ...
    double      watts = 0;
    std::string from;                    ///< field, datasheet, regulator, led, termination, resistor, estimate
    std::string why;                     ///< a sentence: how the figure was found
    int         page = 0;                ///< the datasheet page, when from one
    std::vector<std::pair<std::string, double>> rails;   ///< net -> A drawn from it
    double      tjMax = NAN, thetaJb = NAN, thetaJa = NAN;
    std::string thermalFrom;
    PT          at;
};

struct DI_RAIL
{
    std::string net;
    double      volts = -1;
    std::string voltsFrom;               ///< name, divider, datasheet, termination, assumed
    std::vector<std::string> source;     ///< pads that hold the voltage ("L2.2", "J1.A4")
    std::string sourceRef, sourceKind;   ///< regulator, buck, ldo, vtt, connector, fuse ...
    double      current = 0;
    std::vector<std::pair<std::string, double>> loads;   ///< ref -> A
};

struct DI_DDR
{
    bool                     found = false;
    std::string              family, controller;
    double                   rateMts = 0;
    std::string              rateFrom;
    std::vector<std::string> memories;
};

struct DI_DATASHEET
{
    std::string              url, mpn, footprint;
    int                      pins = 0;
    std::vector<std::string> refs;
};

struct DESIGN_INPUTS
{
    std::vector<DI_PART>      parts;
    std::vector<DI_RAIL>      rails;
    DI_DDR                    ddr;
    std::vector<DI_DATASHEET> datasheets;   ///< the parts whose datasheet would sharpen a figure
    std::vector<std::string>  notes;
    int                       fromDatasheet = 0, estimated = 0;
};

/// aFacts: { ref: DATASHEET::PowerFactsJson } for the datasheets the caller has read.
DESIGN_INPUTS DesignInputs( const PHYSICS& aPhys, const nlohmann::json& aFacts );

nlohmann::json DesignInputsJson( const PHYSICS& aPhys, const nlohmann::json& aRequest );

/// The options the analyses take, filled from the inputs where the request leaves them out: powers, rails, limits,
/// theta_jb (thermal, thermal3d), source, loads, volts (ir_drop for a net), transient_a, load (pdn_ac),
/// family, rate_mts, controller, memories (ddr_timing).  What was filled is listed under "auto".
void FillAnalysisInputs( const PHYSICS& aPhys, nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
