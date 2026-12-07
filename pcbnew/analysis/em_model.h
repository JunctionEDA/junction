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
 * @file em_model.h
 * A board region as an openEMS model (server/em/junction_em.py runs it), ported line for line from the web editor's
 * sim/em-model.ts: the antenna and the chain of nets that feeds it through two-pin parts back to the chip pin that
 * drives it, the region, the copper of every layer clipped to it, the vias, the stackup's dielectrics, the ports, the
 * chain's matching parts as lumped elements, where the mesh must be fine, and for a feed the cascade of tracks, vias
 * and parts the transmission-line solve (em_line.h) takes.
 *
 * The copper comes from KiCad's own geometry (every item's TransformShapeToPolygon on the layer) rather than the
 * web's plotter, so outline point counts differ; what is simulated, the ports, the parts and the line solve agree
 * (tools/wasm-engine/compare/analysis-compare.cjs ONLY=em).
 */

#ifndef EM_MODEL_H
#define EM_MODEL_H

#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "board_physics.h"

class BOARD;

namespace ANALYSIS
{

struct EM_OPTIONS
{
    std::string           antenna, net, source, load;
    std::string           mode = "auto";       ///< auto | antenna | line
    double                band0 = 0, band1 = 0; ///< Hz; found from the parts when not given
    double                fmin = 0, fmax = 0;
    std::string           quality = "normal";   ///< draft | normal | fine
    std::optional<double> margin;
    std::optional<bool>   wholeBoard;
    std::optional<bool>   farfield;
    double                z0 = 0;
};

/// em-model.ts emOptions: the simulate_em tool's arguments (band_ghz, margin_mm, ...) as options.
EM_OPTIONS EmOptionsFromJson( const nlohmann::json& a );

/// router/fieldsolve.ts FeedSection: one track's cross-section.
struct FEED_SECTION
{
    double                                 w = 0, t = 0.035, gap = 0;
    std::vector<std::pair<double, double>> dielectrics;   ///< (th, er) from the track's layer down
    double                                 voidHalf = 0;
    int                                    reference = 0;
};

struct FEED_ELEMENT
{
    enum KIND { LINE, SERIES, SHUNT, VIA } kind = LINE;

    // a line
    double                      len = 0, w = 0, er = 4.5, tand = 0.02, h = 0;
    std::string                 layer, note;
    std::optional<FEED_SECTION> section;

    // a part
    std::string           ref;
    std::optional<double> R, L, C;
    bool                  isShort = false, open = false;

    // a via (L is its inductance, H)
    double      viaL = 0;
    std::string at;
};

struct FEED_CIRCUIT
{
    std::vector<FEED_ELEMENT> elements;
    double                    z0 = 50;
    std::string               ends[2];
    std::vector<std::string>  notes;
};

struct EM_PLAN
{
    nlohmann::json              model;     ///< em-model.ts EmModel, for the runner
    std::optional<FEED_CIRCUIT> circuit;   ///< line mode: the feed (empty when it could not be followed)
    nlohmann::json              what;      ///< what was found (EmPlan.what)
    std::vector<std::string>    notes;
};

/// Find what to simulate and read it out as a model.  Throws ANALYSIS_ERROR with a sentence for the person.  Reads
/// the board's copper through aBoard (call where the board may be read).
EM_PLAN EmModel( const BOARD* aBoard, const PHYSICS& aPhys, const EM_OPTIONS& aOptions );

nlohmann::json FeedCircuitJson( const FEED_CIRCUIT& c );

} // namespace ANALYSIS

#endif
