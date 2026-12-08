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

#include <string>

#include <nlohmann/json.hpp>

#include <datasheet/datasheet_reader.h>

/**
 * The Symbol and Footprint from Datasheet wizard's engine, shared by the desktop dialog, the web editor (wasm job
 * "datasheet_part") and the MCP tool:
 *
 *   read:  a PDF's bytes -> the part number, the packages with their dimensions and the footprint wizard values made
 *          from them (values the datasheet does not give are filled from the package's JEDEC norm and listed as
 *          estimated), and the pin lists;
 *   build: the pins and the wizard values the person checked -> a .kicad_sym library holding the symbol and a
 *          .kicad_mod footprint.
 */
namespace DATASHEET
{

/// { op: "read", maxPages? } with the PDF's bytes, or { op: "build", ... }, or { op: "ipc", id, values } (the
/// Footprint Wizard's IPC wizards) -> the answer, or { error }.
nlohmann::json DatasheetPartJson( const nlohmann::json& aRequest, const std::string& aPdfBytes = std::string() );

/// The read answer for a datasheet already read.
nlohmann::json DatasheetInfoJson( const DATASHEET_INFO& aInfo );

/// The footprint wizard proposal for one package: { wizard, values{}, estimated[], extra{}, footprintName, notes[] }.
nlohmann::json PackageProposal( const PACKAGE_INFO& aPackage, const PIN_SET* aPins );

/// The build answer: { symbol, symbolName, footprint, footprintName, messages, warnings[] }.
nlohmann::json DatasheetBuildJson( const nlohmann::json& aRequest );

/// The footprint file version the wizard's footprints are written with (keep in step with pcbnew's
/// SEXPR_BOARD_FILE_VERSION; pcbnew checks it at compile time).
constexpr int FOOTPRINT_FILE_VERSION = 20261031;

/// A wizard footprint as a .kicad_mod file: its version and generator after the name, as the footprint editor writes
/// them (the wizards themselves, like the web's, leave them out).
std::string FootprintFileText( const std::string& aFootprint, int aVersion = FOOTPRINT_FILE_VERSION );

} // namespace DATASHEET
