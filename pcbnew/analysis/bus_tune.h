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
 * @file bus_tune.h
 * Route > Tune Match Group (the Constraint Manager's Tune Group): length and phase tuning of a whole match group at
 * once, Cadence's auto-interactive delay / phase tune.  The web editor's pcb-tools/bus-tune.ts line for line, on
 * KiCad's own tuner: every meander is an ordinary PCB_TUNING_PATTERN laid by PNS_HEADLESS_SESSION's "tune" command
 * (DRAWING_TOOL::PlaceTuningPattern without its event loop), so the person can edit each one afterwards.
 *
 * Each pass measures the group as the DRC does (CM::GroupStatus).  A pair is phase tuned first on the tail of its
 * shorter line (the skew placer), then every member short of the target gets meanders for the difference: a net or
 * a chain (on its member net with the most straight track) as a single track, a pair as a pair on the head of its
 * run.  The tuner tries the net's longest straight runs first, both sides, keeps the best partial result when one run
 * has too little room and carries the rest to the next.  Delays (ps) become lengths through the net's tuning profile.
 * Members longer than the target cannot be shortened by meanders: they are reported.
 *
 * The tuning is planned on a copy of the board, so it has no side effects; the copy's wire changes are what the
 * caller applies (the desktop as one undo step, the web editor as one edit).
 */

#ifndef BUS_TUNE_H
#define BUS_TUNE_H

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "constraint_model.h"

class BOARD;
class TOOL_MANAGER;

namespace ANALYSIS
{

struct TUNE_OPTIONS
{
    int                   passes = 3;
    double                maxAmplitude = 0, minAmplitude = 0, spacing = 0;   ///< mm; 0 keeps the board's
    std::optional<double> phase;   ///< a pair's phase tolerance when it has none (the group's unit)
};

struct TUNE_LINE
{
    std::string member, net, note;
    double      before = 0, after = 0, target = 0;
    bool        ok = true;
};

struct TUNE_REPORT
{
    std::string            group, unit, targetFrom;
    double                 target = 0, tolerance = 0;
    std::vector<TUNE_LINE> lines;
    int                    patterns = 0;
    bool                   ok = true;
};

/**
 * Tune the match group @p aGroup of @p aModel on @p aBoard itself.  @p aToolMgr is a bare tool manager whose
 * environment is @p aBoard (the tuner registers its own GENERATOR_TOOL in it).  The wire changes of every pattern
 * are added to @p aChanges, folded so each item appears once.  Throws ANALYSIS_ERROR for an unknown group.
 */
TUNE_REPORT TuneGroup( BOARD* aBoard, TOOL_MANAGER* aToolMgr, const CM::MODEL& aModel, const std::string& aGroup,
                       const TUNE_OPTIONS& aOptions, nlohmann::json& aChanges );

/// A copy of the board that shares its project (net classes, tuning profiles) and rules, for planning.
std::unique_ptr<BOARD, void ( * )( BOARD* )> CopyBoard( const BOARD* aBoard );

nlohmann::json TuneReportJson( const TUNE_REPORT& aReport );

/**
 * The "tune_group" analysis: { group, dru? | model?, passes?, maxAmplitude?, minAmplitude?, spacing?, phase? } ->
 * the report (TuneReportJson) plus "changes", the wire changes that make it, planned on a copy of the board.
 */
nlohmann::json TuneGroupJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
