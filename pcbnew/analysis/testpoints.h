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
 * @file testpoints.h
 * Tools > Testpoint Manager (Altium's Testpoint Manager): which nets a bed-of-nails fixture or a flying probe can
 * reach, and one test point per net.  Line for line from the web editor's tools/pcb-tools/testpoints.ts.
 *
 * A test point is a pad with KiCad's fabrication property "Test point pad" (PAD_PROP::TESTPOINT), every pad of a
 * TestPoint footprint, or a via left open in the solder mask on the probe side.  The rules: the probe side, the
 * smallest pad or via a probe lands on, the pitch between test points, the distance from the board edge and from
 * other parts' courtyards, and whether a part's own SMD pads may be probed.  Assigning picks one point per net that
 * has none: existing test pads, then through-hole pads, then vias, then part pads, keeping the pitch.
 */

#ifndef TESTPOINTS_H
#define TESTPOINTS_H

#include <array>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;
class BOARD_ITEM;
class FOOTPRINT;

namespace ANALYSIS
{

struct TESTPOINT_RULES
{
    std::string side = "bottom";   ///< "top", "bottom" or "both"
    double      minSize = 0.8;
    double      minPitch = 1.27;
    double      edgeClearance = 1.0;
    double      partClearance = 0.25;
    bool        componentPads = false;
    bool        skipSinglePad = true;
};

struct PROBE_POINT
{
    std::string              kind;     ///< "testpad", "tht", "via" or "smd"
    std::string              id;       ///< the footprint's or via's KIID
    std::string              ref, pad;
    int                      index = -1;   ///< the pad's place in its footprint
    double                   x = 0, y = 0, size = 0;
    std::vector<std::string> sides;    ///< "top", "bottom"
    bool                     assigned = false;
    std::vector<std::string> problems;
    BOARD_ITEM*              item = nullptr;   ///< the pad or via
};

struct NET_TESTPOINTS
{
    std::string              net;
    int                      pads = 0;
    std::string              status;   ///< "covered", "missing" or "unreachable"
    std::vector<PROBE_POINT> points, candidates;
    std::vector<std::string> problems;
};

struct TESTPOINT_REPORT
{
    TESTPOINT_RULES             rules;
    std::vector<NET_TESTPOINTS> nets;
    int                         covered = 0, missing = 0, unreachable = 0, total = 0;
};

struct TESTPOINT_PICK
{
    std::string net;
    PROBE_POINT point;
    std::string probeSide;   ///< the side its mask opens on, for a via
};

struct TESTPOINT_ASSIGNMENT
{
    std::vector<TESTPOINT_PICK>                      picked;
    std::vector<std::pair<std::string, std::string>> left;   ///< net, why
    std::string                                      label;
};

TESTPOINT_RULES  TestpointRules( const nlohmann::json& aRules );
TESTPOINT_REPORT TestpointReport( const BOARD* aBoard, const TESTPOINT_RULES& aRules );

/// One test point for every net without one (or only the named nets); nothing is changed on the board.
TESTPOINT_ASSIGNMENT AssignTestpoints( const BOARD* aBoard, const TESTPOINT_RULES& aRules,
                                       const std::vector<std::string>& aNets = {} );

/// "C3 pad 2" or "via at 10.2, 4"
std::string TestpointLabel( const PROBE_POINT& p );

/// The report as CSV: one line per test point, then the nets still without one.
std::string TestpointCsv( const TESTPOINT_REPORT& aReport );

/// The bounding box of the board outline (its largest Edge.Cuts loop); false when it has none.
bool BoardOutlineBox( const BOARD* aBoard, std::array<double, 4>& aBox );

/// Whether a footprint is a test point by its library name (TestPoint...) or reference (TPn).
bool IsTestFootprint( const FOOTPRINT* aFootprint );

/// { "kind": "testpoints", "rules": {...}, "assign"?: true, "nets"?: [...] } -> { "report", "assign"? }
nlohmann::json TestpointsJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
