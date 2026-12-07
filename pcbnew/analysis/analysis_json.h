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
 * @file analysis_json.h
 * The board analyses as JSON in and out, with the option and field names the web editor's TypeScript engines use
 * (sim/ir-drop.ts IrOptions / IrResult, sim/thermal.ts ThermalOptions / ThermalResult), so the wasm engine can stand
 * in for them and the two can be compared field by field.
 *
 *   { "kind": "ir_drop", "net": "+3V3", "loads": { "U1": 0.3 }, ... }   -> { "ok": ..., "worst": ..., ... }
 *   { "kind": "thermal", "powers": { "U1": 0.8 }, "rails": { "+3V3": 0.5 }, ... }
 *   { "kind": "si_check", "nets": [...], "rate_gbps": 5, ... }        -> sim/si-check.ts SiResult, + "summary"
 *   { "kind": "supply_nets" }                                            -> { "nets": [ ... ] }
 *
 * A request that cannot run answers { "error": "..." }.  "maps": true adds the per-layer maps.
 */

#ifndef ANALYSIS_JSON_H
#define ANALYSIS_JSON_H

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct SI_RESULT;
/// A signal integrity result with si-check.ts's field names.
nlohmann::json SiJson( const SI_RESULT& aResult );

nlohmann::json RunAnalysisJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
