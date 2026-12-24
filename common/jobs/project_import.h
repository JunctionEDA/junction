/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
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

#ifndef PROJECT_IMPORT_H
#define PROJECT_IMPORT_H

#include <functional>
#include <vector>

#include <kicommon.h>
#include <kiway.h>
#include <wx/string.h>

class JOB;
class REPORTER;

/// Runs one job on the board (KIWAY::FACE_PCB) or schematic (KIWAY::FACE_SCH) side; returns its exit code.
using PROJECT_IMPORT_RUN_JOB = std::function<int( KIWAY::FACE_T aFace, JOB* aJob, REPORTER* aReporter )>;

/**
 * `kicad-cli import`: make a new KiCad project from non-KiCad board and/or schematic files.  Each input is offered
 * to the board importers (which also list the boards of a multi-board project) and the schematic importers; the
 * schematic's net names go to the board import, and the project file links the board(s) and sheets.
 *
 * @param aOutput the project path stem (<stem>.kicad_pro and the imported files beside it); empty names the project
 *                after the first input, in the current directory.
 * @param aLayerMapFile a JSON file mapping source layer names to KiCad layer names, or empty.
 * @param aRunJob runs the board and schematic import jobs (KIWAY::ProcessJob in kicad-cli).
 * @return a CLI::EXIT_CODES value.
 */
KICOMMON_API int ImportNonKicadProject( const std::vector<wxString>& aInputs, const wxString& aOutput,
                                        const wxString& aLayerMapFile, const PROJECT_IMPORT_RUN_JOB& aRunJob,
                                        REPORTER& aReporter );

#endif
