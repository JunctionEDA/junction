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

#include <jobs/project_import.h>

#include <algorithm>
#include <set>

#include <cli/exit_codes.h>
#include <jobs/job_import_utils.h>
#include <jobs/job_pcb_import.h>
#include <jobs/job_sch_import.h>
#include <pgm_base.h>
#include <project.h>
#include <project/project_file.h>
#include <settings/settings_manager.h>
#include <string_utils.h>
#include <wildcards_and_files_ext.h>
#include <wx/fileconf.h>
#include <wx/filename.h>
#include <wx/intl.h>

using namespace CLI;


/// The documents an Altium .PrjPcb lists ([DocumentN] DocumentPath=...), as absolute paths.
static std::vector<wxFileName> altiumProjectDocuments( const wxString& aProjectFile )
{
    std::vector<wxFileName> docs;
    wxFileConfig config( wxEmptyString, wxEmptyString, wxEmptyString, aProjectFile, wxCONFIG_USE_NO_ESCAPE_CHARACTERS );
    wxString     group;
    long         index;

    for( bool more = config.GetFirstGroup( group, index ); more; more = config.GetNextGroup( group, index ) )
    {
        long number;

        if( !group.StartsWith( wxS( "Document" ) ) || !group.Mid( 8 ).ToLong( &number ) )
            continue;

        wxString path = config.Read( group + wxS( "/DocumentPath" ), wxEmptyString );

        if( path.empty() )
            continue;

        wxFileName fn( path, wxPATH_WIN );

        if( !fn.IsAbsolute() )
            fn.MakeAbsolute( wxFileName( aProjectFile ).GetPath() );

        docs.push_back( fn );
    }

    return docs;
}


int ImportNonKicadProject( const std::vector<wxString>& aInputs, const wxString& aOutput,
                           const wxString& aLayerMapFile, const PROJECT_IMPORT_RUN_JOB& aRunJob,
                           REPORTER& aReporter )
{
    std::vector<wxString> inputFiles = aInputs;

    if( inputFiles.empty() )
    {
        aReporter.Report( _( "At least one input file is required\n" ), RPT_SEVERITY_ERROR );
        return EXIT_CODES::ERR_ARGS;
    }

    // An Altium project (.PrjPcb) imports all its schematic sheets as one hierarchy, so the sheets themselves
    // are not separate inputs; its board is imported with it when not given as well.
    for( size_t i = 0; i < inputFiles.size(); ++i )
    {
        if( !wxFileName( inputFiles[i] ).GetExt().IsSameAs( wxS( "PrjPcb" ), false ) )
            continue;

        wxFileName projectFile( inputFiles[i] );
        projectFile.MakeAbsolute();

        std::vector<wxFileName> docs = altiumProjectDocuments( projectFile.GetFullPath() );

        auto listed = [&]( const wxString& aInput )
        {
            wxFileName in( aInput );
            in.MakeAbsolute();

            return std::any_of( docs.begin(), docs.end(),
                                [&]( const wxFileName& d ) { return d.GetFullPath().IsSameAs( in.GetFullPath(), false ); } );
        };

        bool haveBoardInput = false;

        for( size_t j = 0; j < inputFiles.size(); )
        {
            wxString ext = wxFileName( inputFiles[j] ).GetExt();

            if( j != i && ext.IsSameAs( wxS( "SchDoc" ), false ) && listed( inputFiles[j] ) )
            {
                inputFiles.erase( inputFiles.begin() + j );

                if( j < i )
                    --i;

                continue;
            }

            if( ext.Lower().EndsWith( wxS( "pcbdoc" ) ) )
                haveBoardInput = true;

            ++j;
        }

        if( !haveBoardInput )
        {
            for( const wxFileName& doc : docs )
            {
                if( doc.GetExt().Lower().EndsWith( wxS( "pcbdoc" ) ) && doc.FileExists() )
                {
                    inputFiles.insert( inputFiles.begin() + i, doc.GetFullPath() );
                    ++i;
                    break;
                }
            }
        }
    }

    std::map<wxString, wxString> layerMap;

    if( !aLayerMapFile.IsEmpty() )
    {
        wxString error;

        if( !LoadLayerMapFile( aLayerMapFile, layerMap, error ) )
        {
            aReporter.Report( error + wxS( "\n" ), RPT_SEVERITY_ERROR );
            return EXIT_CODES::ERR_ARGS;
        }
    }

    wxFileName projectFn;

    if( !aOutput.IsEmpty() )
    {
        projectFn.Assign( aOutput );

        // The argument is a stem, so a dot in it is part of the name unless it names a project file
        if( projectFn.HasExt() && projectFn.GetExt() != FILEEXT::ProjectFileExtension )
            projectFn.SetName( projectFn.GetFullName() );
    }
    else
    {
        wxFileName firstInput( inputFiles.front() );
        projectFn.AssignDir( wxFileName::GetCwd() );
        projectFn.SetName( firstInput.GetName() );
    }

    projectFn.SetExt( FILEEXT::ProjectFileExtension );
    projectFn.MakeAbsolute();

    if( !projectFn.DirExists()
        && !wxFileName::Mkdir( projectFn.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        aReporter.Report( wxString::Format( _( "Could not create output directory: %s\n" ), projectFn.GetPath() ), RPT_SEVERITY_ERROR );
        return EXIT_CODES::ERR_INVALID_OUTPUT_CONFLICT;
    }

    wxString stem = projectFn.GetName();
    wxString dir = projectFn.GetPath();

    wxFileName boardFn( dir, stem, FILEEXT::KiCadPcbFileExtension );
    wxFileName schFn( dir, stem, FILEEXT::KiCadSchematicFileExtension );

    // LoadProject returns false for a not-yet-existing file but still registers a fully-defaulted
    // active project, so success is signalled by GetProject() returning it.
    SETTINGS_MANAGER& mgr = Pgm().GetSettingsManager();

    mgr.LoadProject( projectFn.GetFullPath(), true );

    PROJECT* project = mgr.GetProject( projectFn.GetFullPath() );

    if( !project )
    {
        aReporter.Report( wxString::Format( _( "Could not create project: %s\n" ), projectFn.GetFullPath() ), RPT_SEVERITY_ERROR );
        return EXIT_CODES::ERR_UNKNOWN;
    }
    REPORTER& reporter = aReporter;

    bool haveBoard = false;
    bool haveSch = false;
    std::vector<FILE_INFO_PAIR> boards;
    int  retCode = EXIT_CODES::SUCCESS;

    std::map<wxString, wxString> netNameMap;
    wxString boardInput;

    // Preserve board-first format detection, but defer loading until the schematic supplies its names.
    for( const wxString& input : inputFiles )
    {
        bool accepted = false;

        if( !haveBoard )
        {
            JOB_PCB_IMPORT probe;
            probe.m_inputFile = input;
            probe.m_probeOnly = true;

            int pcbResult = aRunJob( KIWAY::FACE_PCB, &probe, &reporter );

            if( pcbResult == EXIT_CODES::SUCCESS )
            {
                const auto& sourcePcbs = probe.m_projectBoards;

                if( !sourcePcbs.empty() )
                {
                    const bool         hasMultipleBoards = sourcePcbs.size() > 1;
                    std::set<wxString> usedBoardNames;

                    for( const auto& [pcbId, sourceName] : sourcePcbs )
                    {
                        wxFileName outputFn = boardFn;

                        if( hasMultipleBoards )
                        {
                            wxString boardName = EscapeString( sourceName, CTX_FILENAME );

                            if( boardName.empty() )
                                boardName = pcbId;

                            wxString uniqueBoardName = boardName;
                            unsigned duplicate = 2;

                            while( !usedBoardNames.insert( uniqueBoardName ).second )
                            {
                                uniqueBoardName = wxString::Format( wxS( "%s-%u" ), boardName, duplicate );
                                ++duplicate;
                            }

                            outputFn.SetName( uniqueBoardName );
                        }

                        JOB_PCB_IMPORT pcbJob;
                        pcbJob.m_inputFile = input;
                        pcbJob.m_importPcbId = pcbId;
                        pcbJob.m_isPartOfMultiBoardProject = hasMultipleBoards;
                        pcbJob.SetConfiguredOutputPath( outputFn.GetFullPath() );

                        pcbResult = aRunJob( KIWAY::FACE_PCB, &pcbJob, &reporter );

                        if( pcbResult != EXIT_CODES::SUCCESS )
                        {
                            retCode = pcbResult;
                            break;
                        }

                        boards.emplace_back( KIID(), outputFn.GetFullName() );
                        haveBoard = true;
                    }

                    if( retCode != EXIT_CODES::SUCCESS )
                        break;
                }
                else
                {
                    boards.emplace_back( KIID(), boardFn.GetFullName() );
                    haveBoard = true;
                    boardInput = input;
                }

                accepted = true;
            }
            else if( pcbResult != EXIT_CODES::ERR_UNKNOWN_FILE_FORMAT )
            {
                retCode = pcbResult;
                break;
            }
        }

        // Some formats keep the board and the schematic in one file, so a board input is offered to both faces;
        // a board file without a schematic is still a good board
        if( !haveSch )
        {
            JOB_SCH_IMPORT schJob;
            schJob.m_inputFile = input;
            schJob.m_format = JOB_SCH_IMPORT::FORMAT::AUTO;
            schJob.SetConfiguredOutputPath( schFn.GetFullPath() );

            int schResult = aRunJob( KIWAY::FACE_SCH, &schJob, &reporter );

            if( schResult == EXIT_CODES::SUCCESS )
            {
                haveSch = true;
                netNameMap = std::move( schJob.m_netNameMap );
                accepted = true;
            }
            else if( schResult != EXIT_CODES::ERR_UNKNOWN_FILE_FORMAT && !accepted )
            {
                retCode = schResult;
                break;
            }
        }

        if( accepted )
            continue;

        if( haveBoard && haveSch )
        {
            aReporter.Report( wxString::Format( _( "Could not import '%s': a board and a schematic have already "
                                  "been imported for this project\n" ), input ), RPT_SEVERITY_ERROR );
        }
        else
        {
            aReporter.Report( wxString::Format( _( "No board or schematic importer recognizes the file: %s\n" ), input ), RPT_SEVERITY_ERROR );
        }

        retCode = EXIT_CODES::ERR_INVALID_INPUT_FILE;
        break;
    }

    if( retCode == EXIT_CODES::SUCCESS && !boardInput.empty() )
    {
        JOB_PCB_IMPORT pcbJob;
        pcbJob.m_inputFile = boardInput;
        pcbJob.m_format = JOB_PCB_IMPORT::FORMAT::AUTO;
        pcbJob.m_layerMap = layerMap;
        pcbJob.m_netNameMap = std::move( netNameMap );
        pcbJob.SetConfiguredOutputPath( boardFn.GetFullPath() );
        retCode = aRunJob( KIWAY::FACE_PCB, &pcbJob, &reporter );
    }

    if( retCode == EXIT_CODES::SUCCESS && !haveBoard && !haveSch )
    {
        aReporter.Report( wxString::Format( _( "No inputs could be imported\n" ) ), RPT_SEVERITY_ERROR );
        retCode = EXIT_CODES::ERR_INVALID_INPUT_FILE;
    }

    if( retCode == EXIT_CODES::SUCCESS && project )
    {
        // The schematic handler already registered any sheets; link the board here.
        if( haveBoard )
        {
            std::vector<FILE_INFO_PAIR>& projectBoards = project->GetProjectFile().GetBoards();
            projectBoards = boards;
        }

        if( mgr.SaveProject( projectFn.GetFullPath() ) )
        {
            reporter.Report( wxString::Format( _( "Created project '%s'\n" ),
                                               projectFn.GetFullPath() ),
                             RPT_SEVERITY_INFO );
        }
        else
        {
            aReporter.Report( wxString::Format( _( "Failed to write project file: %s\n" ),
                       projectFn.GetFullPath() ), RPT_SEVERITY_ERROR );
            retCode = EXIT_CODES::ERR_INVALID_OUTPUT_CONFLICT;
        }
    }

    mgr.UnloadProject( project, false );

    return retCode;
}
