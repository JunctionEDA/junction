/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2026 Junction contributors.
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
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
/*
 * Junction: Gerber files (with their drill files and, when there is one, an IPC-D-356 netlist) turned into an
 * editable board, without the GerbView window: each file's board layer is found from its X2 file function, its
 * KiCad / Protel name, or its extension, and the board is written by GBR_TO_PCB_EXPORTER (GerbView's
 * File > Export to PCB Editor), which now also gives the copper its nets.  Used by kicad-cli
 * `gerber convert pcb` and so by the web editor's File > Import > Gerber Files.
 */

#ifndef GERBER_TO_BOARD_H
#define GERBER_TO_BOARD_H

#include <export_to_pcbnew.h>
#include <vector>
#include <wx/string.h>

class GERBER_FILE_IMAGE;


/// How one input file was used.
struct GERBER_TO_BOARD_FILE
{
    wxString m_File;
    wxString m_Layer;      ///< the board layer name, "drill" for holes, or "" when skipped
    wxString m_Message;    ///< why it was skipped, or a reader warning
};


struct GERBER_TO_BOARD_RESULT
{
    std::vector<GERBER_TO_BOARD_FILE> m_Files;
    int                               m_CopperLayers = 2;
    int                               m_Nets = 0;
    int                               m_NetConflicts = 0;
    int                               m_UnplacedTestPoints = 0;
};


/**
 * The board layer for a loaded Gerber file: PCB_LAYER_ID, UNDEFINED_LAYER for hole data (an Excellon
 * file or a Gerber drill file), UNSELECTED_LAYER when it cannot be told.  aInner is the inner copper
 * number (1 = In1_Cu) for an inner copper file, else 0; inner layers are numbered later, once the
 * copper count is known.
 */
int GuessGerberLayer( GERBER_FILE_IMAGE* aImage, const wxString& aPath, int* aInner );


/**
 * Read an IPC-D-356(A) netlist's test points (317 through-hole, 327 surface records, 367 too) in
 * Gerber units, Y up.  Continuation records and other records are skipped.
 */
bool ReadIpcD356( const wxString& aPath, std::vector<IPC356_POINT>& aPoints, wxString* aError );


/**
 * Turn Gerber and drill files (and an optional IPC-D-356 netlist) into a .kicad_pcb file.
 * aLayerOverrides: "file name=layer name" pairs that replace the guessed layer of that file
 * ("drill" for hole data, "skip" to leave it out).
 */
bool ConvertGerbersToBoard( const std::vector<wxString>& aFiles, const wxString& aNetlist,
                            const std::vector<wxString>& aLayerOverrides, const wxString& aOutput,
                            GERBER_TO_BOARD_RESULT& aResult, wxString* aError );

#endif
