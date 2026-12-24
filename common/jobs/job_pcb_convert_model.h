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
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#ifndef JOB_PCB_CONVERT_MODEL_H
#define JOB_PCB_CONVERT_MODEL_H

#include <kicommon.h>
#include "job.h"

/**
 * Convert a mesh 3D model (VRML .wrl/.wrz, or any model KiCad's 3D plugins read) to a STEP file
 * with the same placement, so a footprint can point at the STEP file with its offset, rotation
 * and scale unchanged.
 */
class KICOMMON_API JOB_PCB_CONVERT_MODEL : public JOB
{
public:
    JOB_PCB_CONVERT_MODEL();

    wxString m_inputFile;   ///< The model to convert
    wxString m_outputFile;  ///< Where to write the STEP file
};

#endif
