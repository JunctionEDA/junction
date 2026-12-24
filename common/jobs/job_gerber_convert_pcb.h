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

#ifndef JOB_GERBER_CONVERT_PCB_H
#define JOB_GERBER_CONVERT_PCB_H

#include <kicommon.h>
#include <vector>
#include "job.h"

/**
 * Job to turn Gerber and drill files (and an optional IPC-D-356 netlist) into an editable board
 * (Junction; kicad-cli gerber convert pcb).
 */
class KICOMMON_API JOB_GERBER_CONVERT_PCB : public JOB
{
public:
    JOB_GERBER_CONVERT_PCB();

    std::vector<wxString> m_inputFiles;
    wxString              m_netlistFile;     ///< IPC-D-356 netlist, optional
    std::vector<wxString> m_layerOverrides;  ///< "file=layer" (layer "drill" or "skip" too)
    bool                  m_jsonReport = false;
};

#endif
