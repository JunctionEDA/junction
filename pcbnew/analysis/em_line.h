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
 * @file em_line.h
 * The feed check without a 3D solve, and what any EM answer means, ported from the web editor:
 *  - router/fieldsolve.ts: a 2D field solver for one track's cross-section (its impedance and effective permittivity);
 *  - sim/em-line.ts: the feed's sections cascaded as lossy transmission lines with its vias and parts, S11 / S21 and
 *    the input impedance from the chain's ABCD matrix;
 *  - sim/em-result.ts: the verdict in sentences and an L network that would match the antenna;
 *  - sim/em-run.ts lineAnswer: the simulate_em answer of a feed.
 * The JSON has em-result.ts EmResult's field names, so an openEMS result (server/em/junction_em.py) reads the same.
 */

#ifndef EM_LINE_H
#define EM_LINE_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "em_model.h"

namespace ANALYSIS
{

struct FEED_Z
{
    double z = 0, eeff = 1;
};

/// fieldsolve.ts feedImpedance: the section's impedance, extrapolated from two grids.
FEED_Z FeedImpedance( const FEED_SECTION& aSection, double aRes = 0.01 );

/// em-line.ts solveFeed: { result: EmResult, sections: [...] }.
nlohmann::json SolveFeed( const FEED_CIRCUIT& aCircuit, double aFmin, double aFmax, double aBand0, double aBand1,
                          int aPoints = 401 );

/// em-result.ts emVerdict: { ok, verdict: [...], match? }.
nlohmann::json EmVerdict( const nlohmann::json& aResult, const std::string& aMode, double aZ0 = 50 );

/// em-result.ts lMatch.
nlohmann::json LMatch( double r, double x, double z0, double f );

/// em-run.ts lineAnswer: the simulate_em answer of a feed solved as transmission lines (plan.circuit must be set).
/// "res" holds the EmResult for the plot.
nlohmann::json EmLineAnswer( const EM_PLAN& aPlan );

/// em-run.ts emTouchstone: the result's S-parameters as a Touchstone file; empty name when it has none.
std::pair<std::string, std::string> EmTouchstone( const nlohmann::json& aResult, const std::string& aTitle );

} // namespace ANALYSIS

#endif
