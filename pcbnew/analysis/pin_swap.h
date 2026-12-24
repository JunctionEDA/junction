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
 * @file pin_swap.h
 * Swap groups and Tools > Optimize Pin and Gate Swaps.  Line for line from the web editor's
 * tools/pcb-tools/pin-swap.ts.
 *
 * A footprint's interchangeable pins live in a field KiCad already carries from the symbol to the footprint:
 *
 *     Swap Groups = "IO: 1-8, 11; ADC: A1-A4"
 *
 * Pins in one group may trade nets with each other and nothing else.  Gates (the footprint's units, which Update PCB
 * writes from the symbol) may trade nets with a unit of the same pin count.  The optimiser gives each pin of a group
 * (and each gate) the net that makes its connections to the parts around it shortest: a minimum-total-length
 * assignment (the Hungarian method), which also uncrosses the ratsnest.  Only pads with nothing routed to them move.
 */

#ifndef PIN_SWAP_H
#define PIN_SWAP_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;
class FOOTPRINT;
class PAD;

namespace ANALYSIS
{

struct SWAP_GROUP
{
    std::string              name;
    std::vector<std::string> pins;
};

/// "IO: 1-8, 11; ADC: A1-A4" -> the groups of two or more pins, and the problems found.
std::vector<SWAP_GROUP> ParseSwapGroups( const std::string& aText, std::vector<std::string>* aErrors = nullptr );

/// The footprint's Swap Groups field ("Swap Groups", "Pin Swap Groups" or "Swap_Groups"), "" when none.
std::string SwapGroupText( const FOOTPRINT* aFootprint );

/// The footprint's swap groups, limited to the pads it really has.
std::vector<SWAP_GROUP> SwapGroupsOf( const FOOTPRINT* aFootprint );

/// Why Swap Pad Nets may not swap these pads (one footprint with swap groups, pads not in one group); "" when it may.
std::string SwapGroupRefusal( const std::vector<PAD*>& aPads );

/// Minimum-cost perfect assignment of a square cost matrix: row i gets column result[i].
std::vector<int> Assign( const std::vector<std::vector<double>>& aCost );

struct SWAP_OPTIONS
{
    std::vector<std::string> ids;   ///< footprint KIIDs; all when empty
    bool                     pins = true, gates = true;
    double                   minGain = 0.05;
};

struct SWAP_MOVE
{
    PAD*        pad = nullptr;
    std::string key;   ///< "footprintId#index"
    std::string ref, padNumber, from, to;
};

struct SWAP_SUMMARY
{
    std::string              ref, id, kind, group;   ///< kind "pins" or "gates"
    double                   before = 0, after = 0;
    int                      moves = 0;
    std::vector<std::string> skipped;
};

struct SWAP_RESULT
{
    std::vector<SWAP_MOVE>    moves;
    std::vector<SWAP_SUMMARY> summary;
    double                    before = 0, after = 0;
};

SWAP_RESULT OptimizeSwaps( const BOARD* aBoard, const SWAP_OPTIONS& aOptions );

struct SWAP_PROBLEM
{
    std::string id, ref, message;
};

/// Problems in the board's Swap Groups fields (a pin in two groups, a pad the footprint does not have).
std::vector<SWAP_PROBLEM> SwapGroupProblems( const BOARD* aBoard );

/// { "kind": "pin_swap", "ids"?, "pins"?, "gates"?, "minGain"? } -> { "moves", "summary", "before", "after", "problems" }
nlohmann::json PinSwapJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
