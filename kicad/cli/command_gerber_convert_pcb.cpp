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

#include "command_gerber_convert_pcb.h"
#include <cli/exit_codes.h>
#include <jobs/job_gerber_convert_pcb.h>
#include <kiface_base.h>
#include <string_utils.h>
#include <macros.h>
#include <wx/crt.h>
#include <wx/filename.h>


#define ARG_FILES "files"
#define ARG_NETLIST "--netlist"
#define ARG_LAYER "--layer"
#define ARG_JSON "--json"


CLI::GERBER_CONVERT_PCB_COMMAND::GERBER_CONVERT_PCB_COMMAND() :
        COMMAND( "pcb" )
{
    m_argParser.add_description( UTF8STDSTR( _( "Turn Gerber and drill files into an editable board: each file's "
                                                "layer is found from its X2 attributes, KiCad or Protel name or "
                                                "extension; an IPC-D-356 netlist gives the copper its nets" ) ) );

    m_argParser.add_argument( ARG_FILES )
            .nargs( argparse::nargs_pattern::at_least_one )
            .help( UTF8STDSTR( _( "Gerber and Excellon drill files" ) ) )
            .metavar( "FILES" );

    m_argParser.add_argument( "-o", ARG_OUTPUT )
            .default_value( std::string() )
            .help( UTF8STDSTR( _( "Output board file (.kicad_pcb)" ) ) )
            .metavar( "OUTPUT_FILE" );

    m_argParser.add_argument( ARG_NETLIST )
            .default_value( std::string() )
            .help( UTF8STDSTR( _( "IPC-D-356 netlist whose test points name the copper's nets" ) ) )
            .metavar( "NETLIST_FILE" );

    m_argParser.add_argument( ARG_LAYER )
            .append()
            .default_value( std::vector<std::string>() )
            .help( UTF8STDSTR( _( "Layer of a file, as FILE_NAME=LAYER (e.g. top.art=F.Cu, holes.txt=drill, "
                                  "notes.gbr=skip); may be repeated" ) ) )
            .metavar( "FILE=LAYER" );

    m_argParser.add_argument( ARG_JSON )
            .help( UTF8STDSTR( _( "Print a JSON report of the files, layers and nets" ) ) )
            .flag();
}


int CLI::GERBER_CONVERT_PCB_COMMAND::doPerform( KIWAY& aKiway )
{
    std::unique_ptr<JOB_GERBER_CONVERT_PCB> job = std::make_unique<JOB_GERBER_CONVERT_PCB>();

    for( const std::string& f : m_argParser.get<std::vector<std::string>>( ARG_FILES ) )
        job->m_inputFiles.push_back( From_UTF8( f.c_str() ) );

    for( const std::string& l : m_argParser.get<std::vector<std::string>>( ARG_LAYER ) )
        job->m_layerOverrides.push_back( From_UTF8( l.c_str() ) );

    job->m_netlistFile = From_UTF8( m_argParser.get<std::string>( ARG_NETLIST ).c_str() );
    job->m_jsonReport = m_argParser.get<bool>( ARG_JSON );

    wxString output = From_UTF8( m_argParser.get<std::string>( ARG_OUTPUT ).c_str() );

    if( output.IsEmpty() )
    {
        wxFileName fn( job->m_inputFiles.front() );
        output = fn.GetPath() + wxFileName::GetPathSeparator() + fn.GetName() + wxS( ".kicad_pcb" );
    }

    job->SetConfiguredOutputPath( output );

    return aKiway.ProcessJob( KIWAY::FACE_GERBVIEW, job.get() );
}
