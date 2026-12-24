/*
 * Junction engine: KiCad's board jobs (the work behind kicad-cli's `pcb export ...`, `pcb import`,
 * `pcb upgrade`, `pcb drc` and the editor's jobsets) behind one call, so the web editor, the
 * MCP host and the desktop write the same fabrication files with the same code.
 *
 * A job is described the way a jobset stores it: its type and the JSON of its settings (JOB's
 * own parameters, see common/jobs), plus the few fields kicad-cli sets from its command line.
 * It is run by PCBNEW_JOBS_HANDLER, the handler kicad-cli runs, on the board file it names.
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE.  See the GNU General Public License for more details.
 */

#include "engine_jobs.h"

#include <junction_engine/job_util.h>

#include <algorithm>
#include <functional>
#include <map>
#include <memory>

#include <wx/dir.h>
#include <wx/filename.h>

#include <cli/exit_codes.h>
#include <jobs/job.h>
#include <jobs/job_export_bom.h>
#include <jobs/job_export_pcb_drill.h>
#include <jobs/job_export_pcb_dxf.h>
#include <jobs/job_export_pcb_gencad.h>
#include <jobs/job_export_pcb_gerber.h>
#include <jobs/job_export_pcb_gerbers.h>
#include <jobs/job_export_pcb_idf.h>
#include <jobs/job_export_pcb_ipc2581.h>
#include <jobs/job_export_pcb_ipcd356.h>
#include <jobs/job_export_pcb_odb.h>
#include <jobs/job_export_pcb_pdf.h>
#include <jobs/job_export_pcb_pos.h>
#include <jobs/job_export_pcb_ps.h>
#include <jobs/job_export_pcb_specctra_dsn.h>
#include <jobs/job_export_pcb_stackup.h>
#include <jobs/job_export_pcb_stats.h>
#include <jobs/job_export_pcb_svg.h>
#include <jobs/job_fp_export_svg.h>
#include <jobs/job_fp_upgrade.h>
#include <jobs/job_pcb_convert_model.h>
#include <jobs/job_pcb_downgrade.h>
#include <jobs/job_pcb_drc.h>
#include <jobs/job_pcb_import.h>
#include <jobs/job_sch_import.h>
#include <jobs/project_import.h>
#include <wildcards_and_files_ext.h>
#include <jobs/job_pcb_upgrade.h>
#include <pcbnew_jobs_handler.h>
#include <pgm_base.h>
#include <reporter.h>
#include <settings/settings_manager.h>
#include <string_utils.h>

namespace
{
using json = nlohmann::json;
using namespace JX;

/// The plot options every plotted format shares and kicad-cli takes from its arguments.
void plotExtras( JOB_EXPORT_PCB_PLOT* aJob, const json& aSet )
{
    if( aSet.contains( "layers_arg" ) )
        aJob->m_argLayers = str( aSet, "layers_arg" );

    if( aSet.contains( "common_layers_arg" ) )
        aJob->m_argCommonLayers = str( aSet, "common_layers_arg" );

    if( aSet.contains( "scale" ) && aSet["scale"].is_number() )
        aJob->m_scale = aSet["scale"].get<double>();

    if( aSet.contains( "color_theme" ) )
        aJob->m_colorTheme = str( aSet, "color_theme" );
}


template <typename T>
T* make( const json& aSet, const wxString& aInput )
{
    T* job = new T();

    job->FromJson( aSet );
    job->m_filename = aInput;
    return job;
}


template <typename T>
T* makePlot( const json& aSet, const wxString& aInput )
{
    T* job = make<T>( aSet, aInput );

    plotExtras( job, aSet );

    // kicad-cli leaves the drawing sheet out unless asked (--include-border-title); the SVG command has its own
    // rule, which is the job's
    if( !aSet.contains( "plot_drawing_sheet" ) && !dynamic_cast<JOB_EXPORT_PCB_SVG*>( job ) )
        job->m_plotDrawingSheet = false;

    // and it writes Gerber coordinates in 4.6 (--precision 6)
    if( auto* gerber = dynamic_cast<JOB_EXPORT_PCB_GERBER*>( job ); gerber && !aSet.contains( "precision" ) )
        gerber->m_precision = 6;

    return job;
}


using MAKER = std::function<JOB*( const json&, const wxString& )>;

const std::map<std::string, MAKER>& makers()
{
    static const std::map<std::string, MAKER> s_makers = {
        { "gerbers",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = makePlot<JOB_EXPORT_PCB_GERBERS>( s, in );
              job->m_useBoardPlotParams = flag( s, "use_board_plot_params", false );
              return job;
          } },
        { "gerber", []( const json& s, const wxString& in ) -> JOB* { return makePlot<JOB_EXPORT_PCB_GERBER>( s, in ); } },
        { "svg", []( const json& s, const wxString& in ) -> JOB* { return makePlot<JOB_EXPORT_PCB_SVG>( s, in ); } },
        { "pdf", []( const json& s, const wxString& in ) -> JOB* { return makePlot<JOB_EXPORT_PCB_PDF>( s, in ); } },
        { "dxf",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = makePlot<JOB_EXPORT_PCB_DXF>( s, in );

              // kicad-cli draws graphic items as lines unless asked for contours (--use-contours)
              if( !s.contains( "plot_graphic_items_using_contours" ) )
                  job->m_plotGraphicItemsUsingContours = false;

              if( !s.contains( "polygon_mode" ) )
                  job->m_polygonMode = false;

              return job;
          } },
        { "ps", []( const json& s, const wxString& in ) -> JOB* { return makePlot<JOB_EXPORT_PCB_PS>( s, in ); } },
        { "drill", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_DRILL>( s, in ); } },
        { "pos",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_EXPORT_PCB_POS>( s, in );

              // kicad-cli writes the one file it is asked for, under the name it is given
              job->m_singleFile = flag( s, "single_file", true );
              job->m_nakedFilename = flag( s, "naked_filename", true );
              return job;
          } },
        { "gencad", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_GENCAD>( s, in ); } },
        { "specctra_dsn",
          []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_SPECCTRA_DSN>( s, in ); } },
        { "ipc2581", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_IPC2581>( s, in ); } },
        { "ipcd356", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_IPCD356>( s, in ); } },
        { "odb", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_ODB>( s, in ); } },
        { "idf", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_IDF>( s, in ); } },
        { "stats", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_STATS>( s, in ); } },
        { "stackup", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_PCB_STACKUP>( s, in ); } },
        { "bom",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_EXPORT_BOM>( s, in );
              JX::bomCliDefaults( job, s );
              return job;
          } },
        { "drc", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_PCB_DRC>( s, in ); } },
        { "upgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_PCB_UPGRADE>( s, in );
              job->m_force = flag( s, "force", false );
              return job;
          } },
        { "downgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_PCB_DOWNGRADE>( s, in );
              job->m_outputFile = str( s, "output_file" );
              job->m_target = str( s, "target" );
              job->m_libraryDir = str( s, "library_dir" );
              job->m_variant = str( s, "variant" );
              job->m_force = flag( s, "force", false );
              job->m_dryRun = flag( s, "dry_run", false );
              job->m_dropInsteadOfApproximate = flag( s, "drop_approximations", false );
              return job;
          } },
        { "pcb_import",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_PCB_IMPORT();
              job->FromJson( s );
              job->m_inputFile = in;
              job->m_layerMap = stringMap( s, "layer_map" );
              job->m_netNameMap = stringMap( s, "net_name_map" );
              job->m_probeOnly = flag( s, "probe_only", false );
              job->m_importPcbId = str( s, "import_pcb_id" );
              job->m_isPartOfMultiBoardProject = flag( s, "part_of_multi_board_project", false );
              job->m_netlistFile = str( s, "netlist_file" );
              job->m_sourceProjectDir = str( s, "source_project_dir" );

              if( s.contains( "local_libraries" ) && s["local_libraries"].is_array() )
              {
                  for( const json& lib : s["local_libraries"] )
                  {
                      if( lib.is_string() )
                          job->m_localLibraries.push_back( wxString::FromUTF8( lib.get<std::string>() ) );
                  }
              }

              if( s.contains( "properties" ) && s["properties"].is_object() )
              {
                  for( auto it = s["properties"].begin(); it != s["properties"].end(); ++it )
                  {
                      if( it.value().is_string() )
                          job->m_properties[it.key()] = UTF8( it.value().get<std::string>() );
                  }
              }

              return job;
          } },
        { "fpupgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_FP_UPGRADE();
              job->FromJson( s );
              job->m_libraryPath = in;
              job->m_outputLibraryPath = str( s, "output_library" );
              job->m_force = flag( s, "force", false );
              return job;
          } },
        { "fpsvg",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_FP_EXPORT_SVG();
              job->FromJson( s );
              plotExtras( job, s );
              job->m_libraryPath = in;
              job->m_footprint = str( s, "footprint" );
              return job;
          } },
        { "convert_model",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_PCB_CONVERT_MODEL();
              job->m_inputFile = in;
              job->m_outputFile = str( s, "output_file" );
              return job;
          } },
    };

    return s_makers;
}


} // namespace


std::vector<std::string> EngineJobTypes()
{
    std::vector<std::string> out;

    for( const auto& [name, maker] : makers() )
        out.push_back( name );

    out.push_back( "import_project" );
    return out;
}


namespace
{
/// The schematic step of a project import: the schematic engine is another module, so the host runs it.
struct NEED_SCHEMATIC
{
    json request;
};


/**
 * `kicad-cli import` (ImportNonKicadProject, the steps kicad-cli runs) with the board jobs run here and the schematic
 * job answered by the host:
 *
 *   { "job": "import_project", "inputs": [ "<file>", ... ], "output": "<project stem>", "layer_map_file": "<file>",
 *     "sch_answers": [ { "code": 0, "net_name_map": { ... } } ] }
 *
 * The first run stops at the schematic step and answers { "need_schematic": { "job": "sch_import", "input",
 * "output", "project" } }: the host runs that job on the schematic engine (which writes the schematic, its
 * libraries and the project file with its sheets), puts what it wrote beside the project here, adds its answer to
 * "sch_answers" and runs the import again; the board steps run again, the schematic step takes the answer.
 */
json runProjectImport( const json& aRequest )
{
    std::vector<wxString> inputs;

    if( aRequest.contains( "inputs" ) && aRequest["inputs"].is_array() )
    {
        for( const json& in : aRequest["inputs"] )
        {
            if( in.is_string() )
                inputs.push_back( wxString::FromUTF8( in.get<std::string>() ) );
        }
    }

    json answers = aRequest.value( "sch_answers", json::array() );
    size_t schSteps = 0;
    JOB_LOG log;
    int     code = CLI::EXIT_CODES::ERR_UNKNOWN;

    auto runJob = [&]( KIWAY::FACE_T aFace, JOB* aJob, REPORTER* aReporter ) -> int
    {
        if( aFace == KIWAY::FACE_PCB )
        {
            PCBNEW_JOBS_HANDLER handler( nullptr );
            int                 result = handler.RunJob( aJob, aReporter, nullptr );

            handler.ClearCachedBoard();
            return result;
        }

        JOB_SCH_IMPORT* sch = dynamic_cast<JOB_SCH_IMPORT*>( aJob );

        if( aFace != KIWAY::FACE_SCH || !sch )
            return CLI::EXIT_CODES::ERR_UNKNOWN;

        if( schSteps < answers.size() && answers[schSteps].is_object() )
        {
            const json& a = answers[schSteps++];

            sch->m_netNameMap = stringMap( a, "net_name_map" );
            return a.value( "code", (int) CLI::EXIT_CODES::ERR_UNKNOWN );
        }

        wxString project = wxFileName( sch->GetConfiguredOutputPath() ).GetPathWithSep()
                           + wxFileName( sch->GetConfiguredOutputPath() ).GetName() + wxS( "." )
                           + FILEEXT::ProjectFileExtension;

        throw NEED_SCHEMATIC{ { { "job", "sch_import" },
                                { "input", std::string( sch->m_inputFile.ToUTF8() ) },
                                { "output", std::string( sch->GetConfiguredOutputPath().ToUTF8() ) },
                                { "project", std::string( project.ToUTF8() ) } } };
    };

    try
    {
        code = ImportNonKicadProject( inputs, str( aRequest, "output" ), str( aRequest, "layer_map_file" ), runJob,
                                      log );
    }
    catch( const NEED_SCHEMATIC& need )
    {
        SETTINGS_MANAGER& manager = Pgm().GetSettingsManager();

        if( manager.IsProjectOpen() )
            manager.UnloadProject( &manager.Prj(), false );

        return { { "ok", false }, { "code", CLI::EXIT_CODES::OK }, { "messages", log.m_lines },
                 { "need_schematic", need.request } };
    }
    catch( const IO_ERROR& ioe )
    {
        return { { "ok", false }, { "code", code }, { "messages", log.m_lines },
                 { "error", std::string( ioe.What().ToUTF8() ) } };
    }

    return { { "ok", code == CLI::EXIT_CODES::OK }, { "code", code }, { "messages", log.m_lines } };
}
} // namespace


nlohmann::json RunEngineJob( const nlohmann::json& aRequest, const std::string& aDefaultInput )
{
    if( aRequest.value( "job", std::string() ) == "import_project" )
    {
        json out = runProjectImport( aRequest );

        if( aRequest.contains( "list" ) )
        {
            json files = json::array();

            listFiles( str( aRequest, "list" ), wxEmptyString, files );
            out["files"] = files;
        }

        return out;
    }

    std::string type = aRequest.value( "job", std::string() );
    json        settings = aRequest.value( "settings", json::object() );
    wxString    input = str( aRequest, "input", wxString::FromUTF8( aDefaultInput ) );
    wxString    output = str( aRequest, "output" );
    wxString    listDir = str( aRequest, "list" );

    auto it = makers().find( type );

    if( it == makers().end() )
        return { { "ok", false }, { "code", CLI::EXIT_CODES::ERR_ARGS }, { "error", "unknown job: " + type } };

    if( input.IsEmpty() )
        return { { "ok", false }, { "code", CLI::EXIT_CODES::ERR_INVALID_INPUT_FILE }, { "error", "no input file" } };

    wxFileName in( input );
    in.MakeAbsolute();

    std::unique_ptr<JOB> job;
    JOB_LOG              log;
    int                  code = CLI::EXIT_CODES::ERR_UNKNOWN;
    std::string          error;

    try
    {
        job.reset( it->second( settings, in.GetFullPath() ) );

        // The placement job names its files after the output file; given a folder it would name them after nothing
        // ("-pnp_top.gbr").  Name them after the board, as the job does when it has no output at all.
        if( auto* pos = dynamic_cast<JOB_EXPORT_PCB_POS*>( job.get() );
            pos && output.EndsWith( wxS( "/" ) ) )
        {
            wxString ext = pos->m_format == JOB_EXPORT_PCB_POS::FORMAT::ASCII ? wxS( "pos" )
                           : pos->m_format == JOB_EXPORT_PCB_POS::FORMAT::CSV ? wxS( "csv" )
                                                                              : wxS( "gbr" );

            output += wxFileName( input ).GetName() + wxS( "." ) + ext;
        }

        if( !output.IsEmpty() )
            job->SetConfiguredOutputPath( output );

        // the older-version export names its file itself (kicad-cli's --output)
        if( JOB_PCB_DOWNGRADE* down = dynamic_cast<JOB_PCB_DOWNGRADE*>( job.get() ) )
        {
            if( down->m_outputFile.IsEmpty() )
                down->m_outputFile = output;
        }

        job->SetVarOverrides( stringMap( aRequest, "vars" ) );

        // One handler per run: it keeps the board it loaded, and the next job may name another.
        PCBNEW_JOBS_HANDLER handler( nullptr );

        code = handler.RunJob( job.get(), &log, nullptr );
        handler.ClearCachedBoard();
    }
    catch( const IO_ERROR& ioe )
    {
        error = std::string( ioe.What().ToUTF8() );
    }
    catch( const std::exception& e )
    {
        error = e.what();
    }

    json out = { { "ok", code == CLI::EXIT_CODES::OK && error.empty() }, { "code", code }, { "messages", log.m_lines } };

    if( !error.empty() )
        out["error"] = error;

    if( job )
    {
        json outputs = json::array();

        for( const JOB_OUTPUT& o : job->GetOutputs() )
            outputs.push_back( std::string( o.m_outputPath.ToUTF8() ) );

        out["outputs"] = outputs;

        if( JOB_PCB_DOWNGRADE* down = dynamic_cast<JOB_PCB_DOWNGRADE*>( job.get() ) )
        {
            out["report"] = std::string( down->m_report.ToText( down->m_target ).ToUTF8() );
            out["compat"] = JX::compatReport( down->m_report, down->m_target );
        }
    }

    if( !listDir.IsEmpty() )
    {
        json files = json::array();

        listFiles( listDir, wxEmptyString, files );
        out["files"] = files;
    }

    return out;
}
