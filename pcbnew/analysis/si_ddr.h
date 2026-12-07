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
 * @file si_ddr.h
 * DDR timing on the routed board (the web editor's sim/si-ddr.ts, line for line): the memory bus's nets found by
 * name, each simulated from the controller's pin to every memory pin it reaches (si_wave: the flight time into the
 * receiver's load, as IBIS measures it, and the signal quality), then DQ to DQS skew and the setup and hold margins
 * against tDS / tDH (DDR4: the DQ receiver mask), address and command to clock with tIS / tIH, and the skew inside the
 * DQS and clock pairs.  JEDEC base values without slew derating unless the memory's own are given.
 */

#ifndef SI_DDR_H
#define SI_DDR_H

#include <optional>
#include <string>
#include <vector>

#include "si_wave.h"

namespace ANALYSIS
{

struct DDR_OPTIONS
{
    std::string              family;   ///< ddr2, ddr3, ddr4, lpddr4 ("" found from the names)
    std::optional<double>    rateMts;
    std::string              controller;
    std::vector<std::string> memories;
    std::optional<double>    dqDqsPs, addrCkPs, pairPs, tDsPs, tDhPs, tIsPs, tIhPs, controllerSkewPs;
    PIN_MODELS               models;
    bool                     simulate = true;
};

struct DDR_TO
{
    std::string           memory, pin;
    std::optional<double> flightNs;
    double                routeNs = 0, routeMm = 0;
};

struct DDR_NET
{
    std::string         net, group;
    std::optional<int>  lane;
    std::vector<DDR_TO> to;

    struct QUALITY
    {
        double                overshoot = 0;
        std::optional<double> ringback;
        bool                  ok = true;
    };
    std::optional<QUALITY> quality;
};

struct DDR_CHECK
{
    std::string check, group, memory;
    double      valuePs = 0, limitPs = 0, marginPs = 0;
    bool        ok = true;
    std::string worst;
};

struct DDR_RESULT
{
    std::string              family;
    double                   rateMts = 0, uiPs = 0, tckPs = 0;
    std::string              controller;
    std::vector<std::string> memories;
    std::vector<DDR_NET>     nets;
    std::vector<DDR_CHECK>   checks;
    bool                     ok = true;

    struct
    {
        double                tDs = 0, tDh = 0, tIs = 0, tIh = 0;
        std::string           source;
        std::optional<double> dqMaskUi;
    } timing;

    struct FINDING
    {
        std::string level, text;
    };
    std::vector<FINDING>     findings;
    std::vector<std::string> notes;
};

struct DDR_GROUP
{
    std::string        group;   ///< dq, dqs, dm, addr, ck
    std::optional<int> lane;
    bool               neg = false;
};

/// Which DDR signal a net is by its name: its group and byte lane.
std::optional<DDR_GROUP> DdrGroup( const std::string& aNet );

DDR_RESULT               DdrTiming( const PHYSICS& aPhys, const DDR_OPTIONS& aOptions );
std::vector<std::string> DdrSummary( const DDR_RESULT& aResult );

} // namespace ANALYSIS

#endif
