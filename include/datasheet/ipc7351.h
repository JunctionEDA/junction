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

#pragma once

#include <map>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

/**
 * IPC-7351B land patterns from a package's dimensions: the Footprint Wizard's built-in IPC wizards
 * (server/web/domains/pcb/plugins/ipc7351.ts, line for line: the same values give the same .kicad_mod text) and the
 * datasheet wizard's footprints, which add what a datasheet knows and the plain wizards do not: the pad names of a
 * BGA's balls (depopulated arrays), the exposed pad's pin number, quad packages with fewer pins on the short sides
 * (LGA), SOT-23 / SC-70 pin layouts and dual in-line through-hole packages.
 */
namespace DATASHEET
{

struct IPC_PARAM
{
    std::string name, value, units, hint;
};

struct IPC_PAGE
{
    std::string            name;
    std::vector<IPC_PARAM> params;
};

struct IPC_WIZARD
{
    std::string           id, name, description;
    std::vector<IPC_PAGE> pages;
};

/// What a datasheet adds to a wizard's values (all optional; empty means the plain wizard).
struct IPC_EXTRA
{
    std::vector<std::string> padNames;     ///< periphery pads in pin order (BGA: the balls there are)
    std::string              epName;       ///< the exposed pad's pin number
    int                      pinsX = 0;    ///< quad no-lead: pins on the top and bottom sides each
    int                      pinsY = 0;    ///< quad no-lead: pins on the left and right sides each
    std::string              name;         ///< the footprint's name instead of the IPC name
    std::string              description;
};

struct IPC_BUILT
{
    std::string footprint;   ///< .kicad_mod text, empty when the values do not make one
    std::string messages;
    std::string name;
};

/// The wizards: ipc_chip, ipc_gullwing, ipc_nolead, ipc_bga (as in ipc7351.ts), then ipc_sot and ipc_dip.
const std::vector<IPC_WIZARD>& IpcWizards();

/// Builds a wizard's footprint from its values by parameter name (missing values take the defaults).
IPC_BUILT IpcBuild( const std::string& aId, const std::map<std::string, std::string>& aValues,
                    const IPC_EXTRA* aExtra = nullptr );

/// One request answered the way a plugin wizard answers (editor/fpwizard.ts):
///   { id, op: "describe" | "build", values?: string[][] } -> { name, description, pages, messages, footprint }
/// The engine keeps no values between calls: the caller sends them with every build.
nlohmann::json IpcWizardJson( const nlohmann::json& aRequest );

/// A number written the way JavaScript's String() writes it.
std::string JsNum( double aValue );

} // namespace DATASHEET
