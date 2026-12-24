/*
 * This program source code file is part of Junction, based on KiCad.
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

#pragma once

#include <json_common.h>
#include <wx/string.h>

#include <functional>
#include <memory>
#include <optional>

class BOARD;
class BOARD_COMMIT;
class DRC_ENGINE;
class PCB_MARKER;
class PROGRESS_REPORTER;
namespace KIGFX { class PCB_VIEW; }

/**
 * The board editor's engine work on a newer engine bundle (common/engine_host): Fill All Zones and DRC run in the
 * fetched engine when one is active, and their results come back to the open board as the collaboration
 * protocol's changes (zones, teardrops) and as DRC markers.  When no newer engine is active, or the engine fails,
 * the callers run the desktop's own code instead; a bundle that stops on its own is set aside for good.
 */
namespace PCB_ENGINE
{
/// Whether a newer engine than the desktop's own is in use (JX_ENGINE=builtin turns it off for one run).
bool UseNewerEngine();

/// The engine in use, for a message line ("Newer engine 4.1-..." / "Built-in engine").
wxString Describe();

/**
 * Fills every zone on the newer engine (teardrops rebuilt first, as Fill All Zones does) and applies the result
 * to @a aBoard through @a aCommit.  False when it could not (aError says why); the board is then untouched.
 */
bool FillAllZones( BOARD* aBoard, BOARD_COMMIT& aCommit, KIGFX::PCB_VIEW* aView, PROGRESS_REPORTER* aReporter,
                   wxString* aError );

/**
 * Runs DRC on the newer engine.  Each marker it makes is handed to @a aOnMarker as the same marker made here (the
 * caller adds it to its commit, as DRC_TOOL does with the built-in engine's): its place, layer, path, message and
 * the rule it names, found in @a aDrcEngine's compiled rules.  The schematic and library parity tests are not run:
 * the caller runs those on the built-in engine (DRC_ENGINE::SetProviderFilter).
 * @param aUnits 0 mm, 1 inch, 2 mils: the units the markers' messages are written in.
 */
bool RunDrc( BOARD* aBoard, DRC_ENGINE* aDrcEngine, int aUnits, bool aReportAllTrackErrors,
             const std::function<void( PCB_MARKER* )>& aOnMarker, PROGRESS_REPORTER* aReporter, wxString* aError );

/// Makes one marker of the engine's jx_markers answer on @a aBoard (null when the engine's error code is unknown
/// here).
PCB_MARKER* MarkerFromJson( BOARD* aBoard, DRC_ENGINE* aDrcEngine, const nlohmann::json& aMarker );
} // namespace PCB_ENGINE
