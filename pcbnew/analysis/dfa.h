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
 * @file dfa.h
 * The design-for-assembly checks of Inspect > Manufacturing Checks..., the part of Altium's DFA pre-checks that
 * KiCad's DRC has no test for.  Line for line from the web editor's tools/pcb-tools/dfa.ts:
 *
 *   part_to_edge   a part's courtyard (its pads' box when it has none) closer to the board edge than the assembler
 *                  can hold a panel by; parts whose courtyard crosses the edge are meant to and are left alone
 *   via_in_pad     a via's hole inside an SMD pad: solder wicks down the hole unless it is filled or capped
 *   tombstone      a small two-pad SMD part with one pad tied solidly into a copper pour and the other not
 *   no_fiducials   SMD parts on a side with fewer than two fiducial marks
 *   two_sided      SMD parts on both sides: a second reflow pass
 *   crossover_dielectric  (printed electronics only) two nets' inks crossing with no dielectric patch between them
 *
 * Positions are millimetres in board coordinates; ids are the items' KIIDs.
 */

#ifndef DFA_H
#define DFA_H

#include <optional>
#include <string>
#include <vector>

#include "printed.h"

namespace ANALYSIS
{

struct PHYSICS;

struct DFA_OPTIONS
{
    double partToEdge = 0.5;   ///< smallest courtyard-to-edge distance, mm (0 turns the check off)
    bool   viaInPad = true;
    bool   tombstone = true;
    bool   fiducials = true;
    bool   twoSided = true;
    /// printed electronics (printed.h): crossings of different nets on different conductive layers need a
    /// dielectric patch (crossover_dielectric)
    std::optional<PRINTED_SETTINGS> printed;
};

struct DFA_FINDING
{
    std::string              code, severity, message, ref;
    double                   x = 0, y = 0;
    std::vector<std::string> ids;
};

/// Run the assembly checks over the board aPhys was read from (call where the board may be read).
std::vector<DFA_FINDING> DfaFindings( const PHYSICS& aPhys, const DFA_OPTIONS& aOptions );

} // namespace ANALYSIS

#endif
