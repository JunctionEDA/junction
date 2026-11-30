/*
 * Junction schematic engine: KiCad's schematic jobs (netlists in every format, the bill of
 * materials, plots, ERC, imports from other tools, format conversion) as one WebAssembly
 * module with a small C interface, and the same code as a native program to compare it with.
 *
 * The module is the schematic half of the engine in pcbnew/wasm_engine: it holds no open
 * document.  A job names the root schematic file of a project the host has written to the file
 * system, and is run by EESCHEMA_JOBS_HANDLER, the handler kicad-cli runs, so a netlist made in
 * the browser is the netlist the desktop makes.
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE.  See the GNU General Public License for more details.
 */

#include <clocale>
#include <cstdlib>
#include <functional>
#include <map>
#include <memory>
#include <string>

#include <wx/image.h>
#include <wx/init.h>

#include <junction_engine/job_util.h>
#include <junction_engine/runtime.h>

#include <build_version.h>
#include <cli/exit_codes.h>
#include <eeschema_jobs_handler.h>
#include <eeschema_settings.h>
#include <font/fontconfig.h>
#include <jobs/job_export_bom.h>
#include <jobs/job_export_sch_netlist.h>
#include <jobs/job_export_sch_plot.h>
#include <jobs/job_export_sch_pythonbom.h>
#include <jobs/job_sch_downgrade.h>
#include <wildcards_and_files_ext.h>
#include <jobs/job_sch_erc.h>
#include <jobs/job_sch_import.h>
#include <jobs/job_sch_upgrade.h>
#include <jobs/job_sym_export_svg.h>
#include <jobs/job_sym_upgrade.h>
#include <ki_exception.h>
#include <kiface_base.h>
#include <symbol_editor/symbol_editor_settings.h>

using namespace JX;

namespace
{
std::string g_result;

/// Interface version: bumped when a jx_ function changes shape.  The host checks it.
const int SCH_ENGINE_ABI = 1;

template <typename T>
T* make( const json& aSet, const wxString& aInput )
{
    T* job = new T();

    job->FromJson( aSet );
    job->m_filename = aInput;
    return job;
}


/// The plot options kicad-cli takes from its arguments and a jobset does not store.
template <typename T>
JOB* makePlot( const json& aSet, const wxString& aInput, SCH_PLOT_FORMAT aFormat )
{
    T* job = make<T>( aSet, aInput );

    job->m_plotFormat = aFormat;
    job->m_defaultFont = str( aSet, "default_font" );

    if( aSet.contains( "pages" ) && aSet["pages"].is_array() )
    {
        for( const json& page : aSet["pages"] )
        {
            if( page.is_string() )
                job->m_plotPages.push_back( wxString::FromUTF8( page.get<std::string>() ) );
        }

        job->m_plotAll = job->m_plotPages.empty();
    }

    return job;
}


using MAKER = std::function<JOB*( const json&, const wxString& )>;

const std::map<std::string, MAKER>& makers()
{
    static const std::map<std::string, MAKER> s_makers = {
        { "netlist",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_EXPORT_SCH_NETLIST>( s, in );
              job->m_forImport = flag( s, "for_import", false );
              return job;
          } },
        { "bom",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_EXPORT_BOM>( s, in );
              JX::bomCliDefaults( job, s );
              return job;
          } },
        { "pythonbom", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_EXPORT_SCH_PYTHONBOM>( s, in ); } },
        { "plot_pdf",
          []( const json& s, const wxString& in ) -> JOB*
          { return makePlot<JOB_EXPORT_SCH_PLOT_PDF>( s, in, SCH_PLOT_FORMAT::PDF ); } },
        { "plot_svg",
          []( const json& s, const wxString& in ) -> JOB*
          { return makePlot<JOB_EXPORT_SCH_PLOT_SVG>( s, in, SCH_PLOT_FORMAT::SVG ); } },
        { "plot_dxf",
          []( const json& s, const wxString& in ) -> JOB*
          { return makePlot<JOB_EXPORT_SCH_PLOT_DXF>( s, in, SCH_PLOT_FORMAT::DXF ); } },
        { "plot_ps",
          []( const json& s, const wxString& in ) -> JOB*
          { return makePlot<JOB_EXPORT_SCH_PLOT_PS>( s, in, SCH_PLOT_FORMAT::POST ); } },
        { "erc", []( const json& s, const wxString& in ) -> JOB* { return make<JOB_SCH_ERC>( s, in ); } },
        { "upgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_SCH_UPGRADE>( s, in );
              job->m_force = flag( s, "force", false );
              return job;
          } },
        { "downgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = make<JOB_SCH_DOWNGRADE>( s, in );
              job->m_outputDir = str( s, "output_dir" );
              job->m_target = str( s, "target" );
              job->m_libraryDir = str( s, "library_dir" );
              job->m_variant = str( s, "variant" );
              job->m_force = flag( s, "force", false );
              job->m_dryRun = flag( s, "dry_run", false );
              job->m_dropInsteadOfApproximate = flag( s, "drop_approximations", false );
              return job;
          } },
        { "sch_import",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_SCH_IMPORT();
              job->FromJson( s );
              job->m_inputFile = in;
              job->m_netNameMap = stringMap( s, "net_name_map" );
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
        { "symupgrade",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_SYM_UPGRADE();
              job->FromJson( s );
              job->m_libraryPath = in;
              job->m_outputLibraryPath = str( s, "output_library" );
              job->m_force = flag( s, "force", false );
              return job;
          } },
        { "symsvg",
          []( const json& s, const wxString& in ) -> JOB*
          {
              auto* job = new JOB_SYM_EXPORT_SVG();
              job->FromJson( s );
              job->m_libraryPath = in;
              job->m_symbol = str( s, "symbol" );
              job->m_outputDirectory = str( s, "output_directory" );
              job->m_colorTheme = str( s, "color_theme" );
              job->m_blackAndWhite = flag( s, "black_and_white", false );
              job->m_includeHiddenPins = flag( s, "include_hidden_pins", false );
              job->m_includeHiddenFields = flag( s, "include_hidden_fields", false );
              return job;
          } },
    };

    return s_makers;
}


/// What IFACE::OnKifaceStart gives a kicad-cli run: the editors' settings, registered once.
void startSettings()
{
    static bool s_started = false;

    if( s_started )
        return;

    s_started = true;

    SETTINGS_MANAGER& manager = kiRuntime();

    Kiface().InitSettings( new EESCHEMA_SETTINGS );
    manager.RegisterSettings( new SYMBOL_EDITOR_SETTINGS );
    manager.RegisterSettings( Kiface().KifaceSettings() );

    // start_common is the kiface's own; reached the way a derived kiface reaches it
    struct START : KIFACE_BASE
    {
        using KIFACE_BASE::start_common;
    };

    ( Kiface().*&START::start_common )( KFCTL_CLI );
}
} // namespace


extern "C" {

EMSCRIPTEN_KEEPALIVE int jx_init( int aThreads )
{
    Threads() = aThreads > 0 ? aThreads : 1;

#ifdef __EMSCRIPTEN__
    // One locale wherever the module runs: UTF-8 text (this wxWidgets build converts through the C library, and in
    // the "C" locale a value like 100µF does not convert at all) and "." as the decimal point.  A desktop build takes
    // the user's locale, which is UTF-8 everywhere KiCad runs.
    setenv( "LC_ALL", "C.UTF-8", 1 );
    setenv( "LANG", "C.UTF-8", 1 );
    setlocale( LC_ALL, "C.UTF-8" );
#else
    // the native twin: text in the caller's encoding, as a desktop run has it; numbers stay in the C locale
    setlocale( LC_CTYPE, "" );
#endif

    if( !wxInitialize() )
        return 0;

    wxInitAllImageHandlers();
    kiRuntime();
    startSettings();
    return 1;
}


/// The interface version, the KiCad version the module was built from and the jobs it runs.
EMSCRIPTEN_KEEPALIVE const char* jx_version()
{
    json jobs = json::array();

    for( const auto& [name, maker] : makers() )
        jobs.push_back( name );

    json out = { { "abi", SCH_ENGINE_ABI },
                 { "kicad", std::string( GetBuildVersion().ToUTF8() ) },
                 { "jobs", jobs } };
    g_result = out.dump();
    return g_result.c_str();
}


/**
 * Run one schematic job with kicad-cli's own handler.
 *
 *   { "job": "netlist", "input": "<root schematic>", "output": "<file or folder>",
 *     "settings": { ... the job's parameters as a jobset stores them ... },
 *     "vars": { "NAME": "value" }, "list": "<folder to list afterwards>" }
 *
 * The answer: { ok, code (kicad-cli's exit code), messages: [ { severity, text } ],
 * outputs: [ paths the job reported ], files: [ { name, bytes } ] under "list", ms }.
 */
/// The host put new font files in the font folder: read it again before the next text is drawn.
EMSCRIPTEN_KEEPALIVE void jx_fonts_changed()
{
    Fontconfig()->AddFontFiles( {} );
}


EMSCRIPTEN_KEEPALIVE const char* jx_job( const char* aRequestJson )
{
    json request = json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !request.is_object() )
    {
        g_result = "{\"ok\":false,\"code\":1,\"error\":\"the job request is not JSON\"}";
        return g_result.c_str();
    }

    std::string type = request.value( "job", std::string() );
    json        settings = request.value( "settings", json::object() );
    wxString    input = str( request, "input" );
    wxString    output = str( request, "output" );
    wxString    listDir = str( request, "list" );

    auto it = makers().find( type );

    if( it == makers().end() || input.IsEmpty() )
    {
        json err = { { "ok", false },
                     { "code", CLI::EXIT_CODES::ERR_ARGS },
                     { "error", it == makers().end() ? "unknown job: " + type : std::string( "no input file" ) } };
        g_result = err.dump();
        return g_result.c_str();
    }

    SETTINGS_MANAGER& manager = kiRuntime();

    wxFileName in( input );
    in.MakeAbsolute();

    // The project of the file the job names is the open one, as when kicad-cli is started on it.
    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    wxFileName pro( in );
    pro.SetExt( FILEEXT::ProjectFileExtension );

    if( pro.FileExists() && type != "symupgrade" && type != "symsvg" && type != "sch_import" )
        manager.LoadProject( pro.GetFullPath(), true, true );

    std::unique_ptr<JOB> job;
    JOB_LOG              log;
    int                  code = CLI::EXIT_CODES::ERR_UNKNOWN;
    std::string          error;
    double               t0 = emscripten_get_now();

    try
    {
        job.reset( it->second( settings, in.GetFullPath() ) );

        if( !output.IsEmpty() )
            job->SetConfiguredOutputPath( output );

        // the older-version export names its folder itself (kicad-cli's --output)
        if( JOB_SCH_DOWNGRADE* down = dynamic_cast<JOB_SCH_DOWNGRADE*>( job.get() ) )
        {
            if( down->m_outputDir.IsEmpty() )
                down->m_outputDir = output;
        }

        job->SetVarOverrides( stringMap( request, "vars" ) );

        // One handler per run: it keeps the schematic it loaded, and the next job may name another.
        EESCHEMA_JOBS_HANDLER handler( nullptr );

        code = handler.RunJob( job.get(), &log, nullptr );
        handler.ClearCachedSchematic();
    }
    catch( const IO_ERROR& ioe )
    {
        error = std::string( ioe.What().ToUTF8() );
    }
    catch( const std::exception& e )
    {
        error = e.what();
    }

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    json out = { { "ok", code == CLI::EXIT_CODES::OK && error.empty() },
                 { "code", code },
                 { "messages", log.m_lines },
                 { "ms", emscripten_get_now() - t0 } };

    if( !error.empty() )
        out["error"] = error;

    if( job )
    {
        json outputs = json::array();

        for( const JOB_OUTPUT& o : job->GetOutputs() )
            outputs.push_back( std::string( o.m_outputPath.ToUTF8() ) );

        out["outputs"] = outputs;

        if( JOB_SCH_DOWNGRADE* down = dynamic_cast<JOB_SCH_DOWNGRADE*>( job.get() ) )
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

    g_result = out.dump();
    return g_result.c_str();
}

} // extern "C"

#ifdef __EMSCRIPTEN__
int main()
{
    return 0;
}
#else
/**
 * The native schematic engine: one JSON command per line on stdin, one line of answer on stdout.
 *
 *   { "fn": "version" }
 *   { "fn": "job", "request": { "job": "netlist", "input": "top.kicad_sch", ... } }
 */
int main()
{
    if( !jx_init( 1 ) )
        return 1;

    std::string line;

    while( std::getline( std::cin, line ) )
    {
        if( line.empty() )
            continue;

        std::string out;

        try
        {
            json        cmd = json::parse( line );
            std::string fn = cmd.value( "fn", std::string() );

            if( fn == "version" )
                out = jx_version();
            else if( fn == "job" )
                out = jx_job( cmd.value( "request", json::object() ).dump().c_str() );
            else
                out = "{\"error\":\"unknown fn\"}";
        }
        catch( const std::exception& e )
        {
            out = json( { { "error", e.what() } } ).dump();
        }

        std::cout << out << std::endl;
    }

    return 0;
}
#endif
