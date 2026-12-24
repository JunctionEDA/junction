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
 * @file reliability.h
 * Inspect > Reliability Analysis...: a parts-count reliability prediction (after MIL-HDBK-217F's parts-count method
 * and the reference rates of Siemens SN 29500).  Every part gets a base failure rate for its class at 40 °C, scaled by
 * the Arrhenius factor for the ambient and by the environment, plus its solder joints; the sum is the board's failure
 * rate in FIT and its MTBF.  Line for line from the web editor's parts/reliability.ts.
 */

#ifndef RELIABILITY_H
#define RELIABILITY_H

#include <map>
#include <optional>
#include <string>
#include <vector>

class BOARD;

namespace ANALYSIS
{

struct REL_PART
{
    std::string ref, value, lib, footprint;
    int         pins = 0;
    std::map<std::string, std::string> fields;
    bool        dnp = false, tht = false;
};

struct REL_OPTIONS
{
    std::optional<double>         ambientC;
    std::string                   environment;
    std::optional<double>         missionH;
    std::optional<double>         targetMtbfH;
    std::map<std::string, double> overrides;
};

struct REL_ROW
{
    std::string ref, cls, source;
    double      baseFit = 0, piT = 0, piE = 0, joints = 0, fit = 0, share = 0;
};

struct REL_CLASS_ROW
{
    std::string cls;
    int         parts = 0;
    double      fit = 0, share = 0;
};

struct REL_FINDING
{
    std::string              rule, level, message;
    std::vector<std::string> items;
};

struct REL_RESULT
{
    int                        parts = 0;
    double                     fit = 0, mtbfH = 0, mtbfYears = 0, missionH = 0, reliability = 0, ambientC = 0;
    std::string                environment;
    std::vector<REL_CLASS_ROW> byClass;
    std::vector<REL_ROW>       rows;
    std::vector<std::string>   skipped;
    std::vector<REL_FINDING>   findings;
};

/// The environments (key, label, factor) in the web's order.
struct REL_ENVIRONMENT
{
    std::string key, label;
    double      pi;
};

const std::vector<REL_ENVIRONMENT>& RelEnvironments();

/// The board's parts: its footprints with their pad count and whether any pad is through-hole.
std::vector<REL_PART> ReliabilityParts( const BOARD* aBoard );

REL_RESULT Reliability( const std::vector<REL_PART>& aParts, const REL_OPTIONS& aOptions );

/// "12,345" as en-US toLocaleString writes a whole number.
std::string Grouped( double aValue );

} // namespace ANALYSIS

#endif
