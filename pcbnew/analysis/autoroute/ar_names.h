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

// router/netkind.ts and the name tests of route.ts: what a net carries, from its name.  The answers are kept by name:
// the router asks them of the same few hundred names again and again, and std::regex is slow.

#ifndef AR_NAMES_H
#define AR_NAMES_H

#include <optional>
#include <string>

#include "../si_common.h"
#include "../si_topology.h"

namespace ANALYSIS
{
namespace AR
{

/// A supply net by its name: ground, a rail voltage, or one of the usual rail names (netkind.ts isSupply).
bool isSupply( const std::string& aNet );

/// netkind.ts netKind: "analog", "rf", "switching", "fast", "digital" or "supply".  `aPaired` unset: by the name's end.
std::string netKind( const std::string& aNet, std::optional<bool> aPaired = std::nullopt );

/// netkind.ts pairName: the two nets of a differential pair, by name.
std::optional<PAIR_NAME> pairName( const std::string& aNet );

/// impedance.ts usualImpedance: 90, 100, 50 or 0.
double usualImpedance( const std::string& aNet, bool aPaired );

/// route.ts isCritical: nets a person routes before anything else (RF feeds, crystal lines and USB data).
bool isCritical( const std::string& aNet, const std::string& aKind );

/// A ground net: /^\/?(GND|AGND|DGND|PGND|VSS)/i.
bool isGroundName( const std::string& aNet );

} // namespace AR
} // namespace ANALYSIS

#endif
