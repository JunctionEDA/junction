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
 *   { "kind": "si_waveform", "net": "USB_DP", ... }   -> check_signal_integrity mode "waveform" (integrity-run.ts)
 *   { "kind": "si_channel", "net": "PCIE_TX0_P", ... } -> mode "channel" (the eye)
 *   { "kind": "ddr_timing", ... }                     -> mode "ddr"
 *     "files": { "part.ibs": "<text>" } holds the project's IBIS / AMI / Touchstone files; "waves": true adds the plots' data
 *   { "kind": "pdn_ac", "net": "+3V3", "target_ohm": 0.05, ... } -> simulate_power mode "ac" (pdn-ac.ts pdnBrief)
 *   { "kind": "em", "antenna": "AE1", "band_ghz": [2.4, 2.5], "engine": "auto", ... } -> simulate_em (em-run.ts):
 *     { "simulated", "notes", "model", "circuit"?, "answer"? (a feed solved as lines), "needs_3d"? (send "model" to openEMS) }
 *   { "kind": "supply_nets" }                                            -> { "nets": [ ... ] }
 *   { "kind": "printed", "layer": "User.1", "margin": 0.5 }   -> pcb-tools/printed.ts: { "crossings", "patches" }
 *   { "kind": "rule_sets", "dru": "...", "names"?: [...], "edit"?: {...} } -> pcb-tools/rule-sets.ts:
 *     { "sets", "set_text"?, "dru"? (after the edit), "edit_error"? }
 *   { "kind": "constraint_manager", "dru": "...", "model"?: {...} } -> pcb-tools/constraint-manager.ts:
 *     { "model", "rules", "dru", "nets", "pairs", "chains", "groups", "markers" } (needs the BOARD, not PHYSICS)
 *   { "kind": "body_clearance", "clearance": 0.25, "fold": true } -> mech/body3d.ts (MCP run_checks body_clearance):
 *     { "flat", "folded" (null on a rigid board), "warnings", "parts", "estimated", "bends", "bodies" } (BOARD)
 *   { "kind": "testpoints", "rules": {...}, "assign"?: true, "nets"?: [...] } -> pcb-tools/testpoints.ts:
 *     { "rules", "nets", "covered", "missing", "unreachable", "total", "csv", "assign"?: { "picked", "left", "label" } } (BOARD)
 *   { "kind": "pin_swap", "ids"?: [...], "pins"?: true, "gates"?: true, "minGain"?: 0.05 } -> pcb-tools/pin-swap.ts
 *     optimizeSwaps: { "moves", "summary", "before", "after", "problems" } (BOARD)
 *   { "kind": "sketch_route", "path": [[x,y],...], "nets"?: [...], "layer"?, "gap"?, "width"?, "vias"?, "finish"?, "info"? }
 *       -> sketch_route.cpp SketchRouteJson: tracks along a sketched line, a bus as side-by-side lanes
 *   { "kind": "sketch_place", "path": [[x,y],...], "footprints": [refs], "closed"?, "spacing"?, "rotate"?, "angle_step"?,
 *     "order"? } -> sketch_route.cpp SketchPlaceJson: the footprints along the line, or packed inside the loop
 *   { "kind": "autoplace", "footprints"?: [...], "spacing"?: 0.5, ... } -> router/place.ts place():
 *     { "placements", "score", "outline", "groups", "unknown", ... } (BOARD)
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

/// The kinds RunAnalysisJson answers, for a host to know what it may ask this build.
nlohmann::json AnalysisKinds();

struct PHYSICS;
/// The same on a board already read (safe off the main thread: it touches no BOARD).
nlohmann::json RunAnalysisJson( const PHYSICS& aPhys, const nlohmann::json& aRequest );

/// The "em" kind: reads the board's copper, so call it where the board may be read.
nlohmann::json EmJson( const PHYSICS& aPhys, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
