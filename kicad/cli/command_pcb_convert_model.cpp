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

#include "command_pcb_convert_model.h"
#include "jobs/job_pcb_convert_model.h"
#include "cli/exit_codes.h"
#include <wx/crt.h>
#include <wx/file.h>
#include <wx/filename.h>

CLI::PCB_CONVERT_MODEL_COMMAND::PCB_CONVERT_MODEL_COMMAND() :
        COMMAND( "convert-model" )
{
    addCommonArgs( true, true, IO_TYPE::FILE, IO_TYPE::FILE );
    m_argParser.add_description( UTF8STDSTR(
            _( "Convert a VRML (.wrl, .wrz) 3D model to a STEP file that sits on the footprint exactly where "
               "the VRML model does" ) ) );
}


int CLI::PCB_CONVERT_MODEL_COMMAND::doPerform( KIWAY& aKiway )
{
    std::unique_ptr<JOB_PCB_CONVERT_MODEL> job = std::make_unique<JOB_PCB_CONVERT_MODEL>();

    job->m_inputFile = m_argInput;
    job->m_outputFile = m_argOutput;

    if( !wxFile::Exists( job->m_inputFile ) )
    {
        wxFprintf( stderr, _( "Model file does not exist or is not accessible\n" ) );
        return EXIT_CODES::ERR_INVALID_INPUT_FILE;
    }

    if( job->m_outputFile.IsEmpty() )
    {
        wxFileName out( job->m_inputFile );
        out.SetExt( wxS( "step" ) );
        job->m_outputFile = out.GetFullPath();
    }

    return aKiway.ProcessJob( KIWAY::FACE_PCB, job.get() );
}
