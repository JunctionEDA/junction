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
#include <algorithm>
#include <functional>
#include <map>
#include <memory>
#include <set>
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
#include <kiface_ids.h>
#include <kiface_services.h>
#include <kiway.h>
#include <lib_id.h>
#include <common.h>
#include <project.h>
#include <libraries/library_manager.h>
#include <libraries/library_table.h>
#include <sexpr/sexpr.h>
#include <sexpr/sexpr_parser.h>
#include <wx/filename.h>
#include <symbol_editor/symbol_editor_settings.h>
#include <symbol_split_units.h>
#include <datasheet/datasheet_part.h>
#include <eeschema_helpers.h>
#include <netlist_exporter_spice.h>
#include <reporter.h>
#include <richio.h>
#include <schematic.h>
#include <sch_line.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <sim/sim_model_estimate.h>
#include <sim/sim_probe.h>
#include <sim/sim_net_states_sch.h>
#include <base_units.h>
#include <fstream>
#include <sstream>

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


/**
 * The footprint side of a schematic job.  On the desktop the netlist exporters and ERC ask CvPcb (through the KIWAY)
 * for a footprint's pad numbers, to bind symbol pins to pads through the symbol's pin map (getFootprintPadNumbers in
 * cvpcb.cpp, which loads the footprint from the library tables).  The schematic module has no footprint loader, so
 * this stand-in reads the footprint file itself: the library is looked up in the project's footprint table, then the
 * global one, then in FP_HOST_DIR, where the host puts library footprints it fetched (<nick>.pretty/<name>.kicad_mod).
 * The pad numbers are the footprint's non-empty (pad "<number>" ...) entries, which is what FOOTPRINT::Pads() gives.
 * Footprints that could not be found are listed so the host can fetch them and run the job again.
 */
const char* FP_HOST_DIR = "/jx-fp";
std::set<wxString> g_fpMissing;


/// Where a footprint was looked for: its file, or why there is none (KIFACE_TEST_FOOTPRINT_LINK_*).
struct FOOTPRINT_LOOKUP
{
    wxString file;
    int      status = KIFACE_TEST_FOOTPRINT_LINK_NO_LIBRARY;
};


FOOTPRINT_LOOKUP findFootprint( const LIB_ID& aId, PROJECT* aProject )
{
    const wxString nick = aId.GetLibNickname();
    const wxString name = aId.GetLibItemName();
    std::vector<wxString> dirs;
    bool                  disabled = false;

    auto addTable = [&]( const wxFileName& aTable, LIBRARY_TABLE_SCOPE aScope )
    {
        if( !aTable.FileExists() )
            return;

        LIBRARY_TABLE table( aTable, aScope, LIBRARY_TABLE_TYPE::FOOTPRINT );

        for( const LIBRARY_TABLE_ROW& row : table.Rows() )
        {
            if( !nick.IsEmpty() && row.Nickname() != nick )
                continue;

            if( row.Disabled() )
                disabled = true;
            else if( row.Type().IsEmpty() || row.Type().CmpNoCase( wxT( "KiCad" ) ) == 0 )
                dirs.push_back( ExpandEnvVarSubstitutions( row.URI(), aProject ) );
        }
    };

    if( aProject )
        addTable( wxFileName( aProject->GetProjectPath(), FILEEXT::FootprintLibraryTableFileName ),
                  LIBRARY_TABLE_SCOPE::PROJECT );

    addTable( wxFileName( LIBRARY_MANAGER::DefaultGlobalTablePath( LIBRARY_TABLE_TYPE::FOOTPRINT ) ),
              LIBRARY_TABLE_SCOPE::GLOBAL );

    if( !nick.IsEmpty() && wxFileName::DirExists( wxString( FP_HOST_DIR ) + wxT( "/" ) + nick + wxT( ".pretty" ) ) )
        dirs.push_back( wxString( FP_HOST_DIR ) + wxT( "/" ) + nick + wxT( ".pretty" ) );

    FOOTPRINT_LOOKUP out;

    if( dirs.empty() )
    {
        out.status = disabled ? KIFACE_TEST_FOOTPRINT_LINK_LIBRARY_NOT_ENABLED : KIFACE_TEST_FOOTPRINT_LINK_NO_LIBRARY;
        return out;
    }

    out.status = KIFACE_TEST_FOOTPRINT_LINK_NO_FOOTPRINT;

    for( const wxString& dir : dirs )
    {
        wxFileName file( dir, name, FILEEXT::KiCadFootprintFileExtension );

        if( aProject && !file.IsAbsolute() )
            file.MakeAbsolute( aProject->GetProjectPath() );

        if( file.FileExists() )
        {
            out.file = file.GetFullPath();
            out.status = 0;
            break;
        }
    }

    return out;
}


/// ERC's footprint link test (testFootprintLink in cvpcb.cpp): 0, or why the footprint cannot be found.
int footprintLinkStatus( const wxString& aFootprint, PROJECT* aProject )
{
    LIB_ID id;
    id.Parse( aFootprint );

    FOOTPRINT_LOOKUP found = findFootprint( id, aProject );

    if( found.status != 0 )
        g_fpMissing.insert( aFootprint );

    return found.status;
}


void footprintPadNumbers( const wxString& aFootprint, PROJECT* aProject, std::set<wxString>& aPads )
{
    LIB_ID id;

    if( id.Parse( aFootprint ) >= 0 )
        return;

    wxString path = findFootprint( id, aProject ).file;

    if( path.IsEmpty() )
    {
        g_fpMissing.insert( aFootprint );
        return;
    }

    try
    {
        SEXPR::PARSER           parser;
        std::unique_ptr<SEXPR::SEXPR> root( parser.ParseFromFile( std::string( path.ToUTF8() ) ) );

        if( !root || !root->IsList() )
            return;

        for( size_t i = 1; i < root->GetNumberOfChildren(); i++ )
        {
            SEXPR::SEXPR* item = root->GetChild( i );

            if( !item->IsList() || item->GetNumberOfChildren() < 2 || !item->GetChild( 0 )->IsSymbol()
                || item->GetChild( 0 )->GetSymbol() != "pad" )
            {
                continue;
            }

            SEXPR::SEXPR* number = item->GetChild( 1 );
            std::string   text;

            if( number->IsString() )
                text = number->GetString();
            else if( number->IsSymbol() )
                text = number->GetSymbol();
            else if( number->IsInteger() )
                text = std::to_string( number->GetLongInteger() );

            if( !text.empty() )
                aPads.insert( wxString::FromUTF8( text ) );
        }
    }
    catch( ... )
    {
        // a footprint that does not read gives no pads, as on the desktop
    }
}


/// CvPcb's kiface as far as a schematic job asks it: the pad numbers and the footprint link test.
struct FOOTPRINT_FACE : KIFACE
{
    bool      OnKifaceStart( PGM_BASE*, int, KIWAY* ) override { return true; }
    void      OnKifaceEnd() override {}
    void      Reset() override {}
    wxWindow* CreateKiWindow( wxWindow*, int, KIWAY*, int ) override { return nullptr; }
    void      GetActions( std::vector<TOOL_ACTION*>& ) const override {}

    void* IfaceOrAddress( int aId ) override
    {
        if( aId == KIFACE_FOOTPRINT_PAD_NUMBERS )
            return KifaceServiceAddress<KIFACE_FOOTPRINT_PAD_NUMBERS_SERVICE>( &footprintPadNumbers );

        if( aId == KIFACE_TEST_FOOTPRINT_LINK )
            return KifaceServiceAddress<KIFACE_TEST_FOOTPRINT_LINK_SERVICE>( &footprintLinkStatus );

        return nullptr;
    }
};


/// The KIWAY a kicad-cli run has, with CvPcb as its only other kiface and no frames.
struct ENGINE_KIWAY : KIWAY
{
    ENGINE_KIWAY() : KIWAY( KFCTL_CLI ) {}

    KIFACE* KiFACE( FACE_T aFaceId, bool doLoad = true ) override
    {
        static FOOTPRINT_FACE s_face;
        return aFaceId == FACE_CVPCB ? &s_face : nullptr;
    }

    KIWAY_PLAYER* Player( FRAME_T, bool = true, wxTopLevelWindow* = nullptr ) override { return nullptr; }
};


KIWAY& engineKiway()
{
    static ENGINE_KIWAY s_kiway;
    return s_kiway;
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


std::string u8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}


/// The netlist exporter's items and estimates as the host reads them: ref -> { name, pins: { pin: { net,
/// current } } } where current names the ngspice vector of the current into that pin.
json simItems( const NETLIST_EXPORTER_SPICE& aExporter )
{
    json items = json::object();

    for( const SPICE_ITEM& item : aExporter.GetItems() )
    {
        if( !item.model || !item.model->IsEnabled() )
            continue;

        std::string name = item.model->SpiceGenerator().ItemName( item );
        std::string lower = name;
        std::transform( lower.begin(), lower.end(), lower.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
        json pins = json::object();
        const SIM_ESTIMATE* est = aExporter.FindEstimate( wxString::FromUTF8( item.refName ) );

        for( size_t i = 0; i < item.pinNumbers.size() && i < item.pinNetNames.size(); ++i )
        {
            json pin = { { "net", item.pinNetNames[i] } };
            const std::string& num = item.pinNumbers[i];

            if( est && est->simulated )
            {
                std::string v = est->CurrentVector( name, num );

                if( !v.empty() )
                    pin["current"] = v;
            }
            else if( item.model->GetPinCount() == 2 )
            {
                for( int k = 0; k < 2; ++k )
                {
                    if( item.model->GetPin( k ).symbolPinNumber == wxString::FromUTF8( num ) )
                    {
                        pin["current"] = "I(" + lower + ")";
                        pin["sign"] = k == 0 ? 1 : -1;
                    }
                }
            }
            else
            {
                for( int k = 0; k < item.model->GetPinCount(); ++k )
                {
                    const SIM_MODEL_PIN& mp = item.model->GetPin( k );

                    if( mp.symbolPinNumber == wxString::FromUTF8( num ) )
                    {
                        std::string pn = mp.modelPinName;
                        std::transform( pn.begin(), pn.end(), pn.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
                        pin["current"] = "I(" + lower + ":" + pn + ")";
                    }
                }
            }

            pins[num] = pin;
        }

        json j = { { "name", name }, { "pins", pins } };

        if( est )
            j["estimated"] = true;

        items[item.refName] = j;
    }

    return items;
}


/**
 * The simulator's shared core (eeschema/sim): the estimated models of the parts with none, the SPICE netlist with
 * them, and the current in every wire of a net.
 *
 *   { op: "estimate", input, datasheets: { ref: <power facts> }, netlist?: bool }
 *       -> { parts: [ SIM_MODEL_ESTIMATE::ToJson + { line, currents: { pin: vector } } ], datasheets: [ { url, mpn,
 *            footprint, pins, refs } ], netlist? }
 *   { op: "netlist", input, estimate: bool, datasheets, sim_command: bool }
 *       -> { netlist, items: { ref: { name, pins: { pin: { net, current, sign? } } } }, estimates: [ ... ] }
 *   { op: "wire_currents", input, sheet: "<human path or uuid path>", net?: "...", nets?: [ ... ],
 *     pins?: { "R1:1": A }, vectors?: { "r1#branch": A, ... }, estimate?: bool, datasheets? }
 *       -> { segments: [ { uuid, start: [x, y], end: [x, y], net, current, dir } ], nets: { net: { unknown_pins,
 *            off_sheet, residual } }, pins }    (mm, Y down; dir relative to start -> end)
 *   { op: "net_states", input, net: "<net name or REF:pin>" | nets: [ ... ], sheet?, datasheets?, measured?: V,
 *     with_input?: bool }
 *       -> { net, role, states: [ { name, kind, voltage, vmin?, vmax?, currents: [ { pin, current, note? } ],
 *            readings: [ { pin, label, reads, vil?, vih?, source? } ], conditions, estimated, source, matches? } ],
 *            notes, input? }   (common/analysis/net_states.h; nets: { results: { net: <that> } })
 */
json simRequest( const json& aRequest )
{
    std::string op = aRequest.value( "op", std::string() );
    wxString    input = str( aRequest, "input" );

    if( op != "estimate" && op != "netlist" && op != "wire_currents" && op != "net_states" )
        return { { "error", "unknown op: " + op + " (estimate, netlist, wire_currents, net_states)" } };

    if( input.IsEmpty() )
        return { { "error", "no input schematic" } };

    SETTINGS_MANAGER& manager = kiRuntime();
    wxFileName        in( input );
    in.MakeAbsolute();

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    wxFileName pro( in );
    pro.SetExt( FILEEXT::ProjectFileExtension );

    if( pro.FileExists() )
        manager.LoadProject( pro.GetFullPath(), true, true );
    else if( !manager.IsProjectOpen() )
        manager.LoadProject( "" ); // kicad-cli's null project (PGM_BASE::InitPgm): without one, loading reads out of bounds

    json out;

    try
    {
        std::unique_ptr<SCHEMATIC> sch( EESCHEMA_HELPERS::LoadSchematic( in.GetFullPath(), true, false,
                                                                         manager.IsProjectOpen() ? &manager.Prj() : nullptr ) );

        if( !sch )
        {
            out = { { "error", "the schematic could not be read" } };
        }
        else if( op == "net_states" )
        {
            json   facts = aRequest.value( "datasheets", json::object() );
            double measured = aRequest.contains( "measured" ) && aRequest["measured"].is_number()
                                      ? aRequest["measured"].get<double>()
                                      : NAN;
            wxString sheet = str( aRequest, "sheet" );
            std::vector<wxString> nets;

            if( aRequest.contains( "net" ) && aRequest["net"].is_string() )
                nets.push_back( str( aRequest, "net" ) );

            if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
            {
                for( const json& n : aRequest["nets"] )
                {
                    if( n.is_string() )
                        nets.push_back( wxString::FromUTF8( n.get<std::string>() ) );
                }
            }

            // a local net name ("SDA") on a sheet is that sheet's "/Sheet/SDA"
            auto one = [&]( const wxString& aNet )
            {
                json a = SIM_NET_STATES_SCH::AnalyzeJson( *sch, aNet, &facts, measured );

                if( a.contains( "error" ) && !sheet.IsEmpty() && !aNet.StartsWith( wxS( "/" ) ) )
                {
                    wxString local = sheet.EndsWith( wxS( "/" ) ) ? sheet + aNet : sheet + wxS( "/" ) + aNet;
                    json     b = SIM_NET_STATES_SCH::AnalyzeJson( *sch, local, &facts, measured );

                    if( !b.contains( "error" ) )
                        return b;
                }

                return a;
            };

            if( nets.empty() )
            {
                out = { { "error", "net_states needs a net (a net name or a pin like \"U1:12\")" } };
            }
            else if( nets.size() == 1 && !aRequest.contains( "nets" ) )
            {
                out = one( nets[0] );

                if( !flag( aRequest, "with_input", false ) )
                    out.erase( "input" );
            }
            else
            {
                json results = json::object();

                for( const wxString& n : nets )
                {
                    json a = one( n );

                    if( !flag( aRequest, "with_input", false ) )
                        a.erase( "input" );

                    results[u8( n )] = a;
                }

                out = { { "results", results } };
            }
        }
        else
        {
            NETLIST_EXPORTER_SPICE exporter( sch.get(), &engineKiway() );
            json                   facts = aRequest.value( "datasheets", json::object() );
            bool                   estimate = op == "estimate" || flag( aRequest, "estimate", false );
            unsigned               options = NETLIST_EXPORTER_SPICE::OPTION_DEFAULT_FLAGS;

            if( estimate )
                options |= NETLIST_EXPORTER_SPICE::OPTION_ESTIMATE_MODELS;

            if( flag( aRequest, "sim_command", true ) )
                options |= NETLIST_EXPORTER_SPICE::OPTION_SIM_COMMAND;

            if( facts.is_object() )
                exporter.SetDatasheetFacts( facts );

            WX_STRING_REPORTER reporter;
            STRING_FORMATTER   formatter;
            bool               ok = exporter.DoWriteNetlist( wxEmptyString, options, formatter, reporter );
            json               items = simItems( exporter );

            out["ok"] = ok;

            if( !reporter.GetMessages().IsEmpty() )
                out["messages"] = u8( reporter.GetMessages() );

            json estimates = json::array();

            for( const SIM_ESTIMATE& e : exporter.GetEstimates() )
            {
                json j = SIM_MODEL_ESTIMATE::ToJson( e );

                if( const SPICE_ITEM* item = exporter.FindItem( wxString::FromUTF8( e.ref ) ); item && e.simulated )
                {
                    j["line"] = item->model->SpiceGenerator().ItemLine( *item );
                    j["item"] = item->model->SpiceGenerator().ItemName( *item );
                    json currents = json::object();

                    for( const std::string& p : e.ports )
                        currents[p] = e.CurrentVector( j["item"].get<std::string>(), p );

                    j["currents"] = currents;
                }

                estimates.push_back( j );
            }

            if( op == "estimate" )
            {
                // the datasheets worth reading (design_inputs.cpp's list, for the schematic's parts)
                json sheets = json::array();
                std::map<std::string, size_t> byUrl;

                for( const SCH_SHEET_PATH& sheet : sch->Hierarchy() )
                {
                    for( SCH_ITEM* item : sheet.LastScreen()->Items().OfType( SCH_SYMBOL_T ) )
                    {
                        SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );

                        if( symbol->IsPower() || !SIM_MODEL_ESTIMATE::HasNoSimFields( *symbol ) )
                            continue;

                        SIM_ESTIMATE_PART part = SIM_MODEL_ESTIMATE::PartOf( *symbol, &sheet, sch->GetCurrentVariant() );
                        std::string       url = part.datasheet;

                        if( !SIM_MODEL_ESTIMATE::WantsDatasheet( SIM_MODEL_ESTIMATE::Classify( part ) )
                            || !( url.rfind( "http", 0 ) == 0 || ( url.size() > 4 && url.substr( url.size() - 4 ) == ".pdf" ) ) )
                        {
                            continue;
                        }

                        if( byUrl.count( url ) )
                        {
                            json& refs = sheets[byUrl[url]]["refs"];

                            if( std::find( refs.begin(), refs.end(), part.ref ) == refs.end() )
                                refs.push_back( part.ref );

                            continue;
                        }

                        byUrl[url] = sheets.size();
                        sheets.push_back( { { "url", url }, { "mpn", part.mpn.empty() ? part.value : part.mpn },
                                            { "footprint", part.footprint }, { "pins", (int) part.pins.size() },
                                            { "refs", json::array( { part.ref } ) } } );
                    }
                }

                out["parts"] = estimates;
                out["datasheets"] = sheets;

                if( flag( aRequest, "netlist", false ) )
                    out["netlist"] = formatter.GetString();
            }
            else if( op == "netlist" )
            {
                out["netlist"] = formatter.GetString();
                out["items"] = items;
                out["estimates"] = estimates;
            }
            else
            {
                // the sheet: by its human readable path ("/", "/Power/") or its uuid path
                wxString               want = str( aRequest, "sheet" );
                const SCH_SHEET_PATH*  sheet = nullptr;
                SCH_SHEET_LIST         hierarchy = sch->Hierarchy();

                for( const SCH_SHEET_PATH& sp : hierarchy )
                {
                    if( want.IsEmpty() || sp.PathHumanReadable( false ) == want || sp.PathHumanReadable( true ) == want
                        || sp.Path().AsString() == want )
                    {
                        sheet = &sp;
                        break;
                    }
                }

                if( !sheet )
                {
                    out = { { "error", "no sheet " + u8( want ) } };
                }
                else
                {
                    std::map<wxString, double> pins;

                    if( aRequest.contains( "pins" ) && aRequest["pins"].is_object() )
                    {
                        for( const auto& [k, v] : aRequest["pins"].items() )
                        {
                            if( v.is_number() )
                                pins[wxString::FromUTF8( k )] = v.get<double>();
                        }
                    }
                    else if( aRequest.contains( "vectors" ) && aRequest["vectors"].is_object() )
                    {
                        std::map<std::string, double> vectors;

                        for( const auto& [k, v] : aRequest["vectors"].items() )
                        {
                            if( v.is_number() )
                                vectors[k] = v.get<double>();
                        }

                        pins = SIM_PROBE::PinCurrents( exporter, vectors );
                    }

                    std::set<wxString> nets;

                    if( aRequest.contains( "net" ) && aRequest["net"].is_string() )
                        nets.insert( str( aRequest, "net" ) );

                    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
                    {
                        for( const json& n : aRequest["nets"] )
                        {
                            if( n.is_string() )
                                nets.insert( wxString::FromUTF8( n.get<std::string>() ) );
                        }
                    }

                    // no net named: every net with a wire on the sheet
                    if( nets.empty() )
                    {
                        for( SCH_ITEM* item : sheet->LastScreen()->Items().OfType( SCH_LINE_T ) )
                        {
                            SCH_LINE* line = static_cast<SCH_LINE*>( item );

                            if( line->IsWire() )
                            {
                                if( std::optional<wxString> c = line->GetConnectionName( sheet ) )
                                    nets.insert( *c );
                            }
                        }
                    }

                    json segments = json::array(), perNet = json::object();
                    auto mm = []( const VECTOR2I& p )
                    {
                        return json::array( { schIUScale.IUTomm( p.x ), schIUScale.IUTomm( p.y ) } );
                    };

                    for( const wxString& net : nets )
                    {
                        SIM_PROBE_REPORT report;

                        for( const SIM_WIRE_CURRENT& c : SIM_PROBE::WireCurrents( *sheet, net, pins, &report ) )
                        {
                            segments.push_back( { { "uuid", u8( c.wire.AsString() ) }, { "start", mm( c.start ) },
                                                  { "end", mm( c.end ) }, { "net", u8( net ) },
                                                  { "current", c.current }, { "dir", c.dir } } );
                        }

                        json unknown = json::array();

                        for( const wxString& u : report.unknownPins )
                            unknown.push_back( u8( u ) );

                        perNet[u8( net )] = { { "unknown_pins", unknown }, { "off_sheet", report.offSheet },
                                              { "residual", report.residual }, { "boundaries", report.boundaries } };
                    }

                    json pinsOut = json::object();

                    for( const auto& [k, v] : pins )
                        pinsOut[u8( k )] = v;

                    out["segments"] = segments;
                    out["nets"] = perNet;
                    out["pins"] = pinsOut;
                }
            }
        }
    }
    catch( const IO_ERROR& ioe )
    {
        out = { { "error", u8( ioe.What() ) } };
    }
    catch( const std::exception& e )
    {
        out = { { "error", e.what() } };
    }

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    return out;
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
                 { "jobs", jobs },
                 { "datasheet", true },
                 { "sim", true } };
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
/**
 * The Symbol and Footprint from Datasheet wizard (common/datasheet/datasheet_part.h): { op: "read", pdf: "<file>" }
 * reads a datasheet, { op: "build", ... } makes the symbol and the footprint, { op: "ipc", id, values } builds one
 * IPC-7351B footprint wizard.  { op: "split_units", symbol, name?, max_pins?, stack_power? } is the Symbol Editor's
 * Edit > Split into Units (symbol_split_units.h) on a symbol's text.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_datasheet( const char* aRequestJson )
{
    json request = json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !request.is_object() )
        request = json::object();

    if( request.value( "op", std::string() ) == "split_units" )
    {
        try
        {
            g_result = SplitSymbolUnitsJson( request.dump() );
        }
        catch( const std::exception& e )
        {
            g_result = json( { { "error", e.what() } } ).dump();
        }

        return g_result.c_str();
    }

    std::string bytes;
    std::string pdf = request.value( "pdf", std::string() );

    if( !pdf.empty() )
    {
        std::ifstream     f( pdf, std::ios::binary );
        std::stringstream ss;
        ss << f.rdbuf();
        bytes = ss.str();
    }

    try
    {
        g_result = DATASHEET::DatasheetPartJson( request, bytes ).dump();
    }
    catch( const std::exception& e )
    {
        g_result = json( { { "error", e.what() } } ).dump();
    }

    return g_result.c_str();
}


/// The simulator's shared core: simRequest above.
EMSCRIPTEN_KEEPALIVE const char* jx_sim( const char* aRequestJson )
{
    json request = json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !request.is_object() )
        request = json::object();

    g_result = simRequest( request ).dump( -1, ' ', false, json::error_handler_t::replace );
    return g_result.c_str();
}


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

    // "project": the project an import is the schematic step of (`kicad-cli import`): it is made (or read) before
    // the job, the job registers its sheets in it, and it is written afterwards
    wxString importProject = str( request, "project" );

    if( !importProject.IsEmpty() )
        manager.LoadProject( importProject, true );
    else if( pro.FileExists() && type != "symupgrade" && type != "symsvg" && type != "sch_import" )
        manager.LoadProject( pro.GetFullPath(), true, true );

    if( !manager.IsProjectOpen() )
        manager.LoadProject( "" ); // kicad-cli's null project (PGM_BASE::InitPgm): without one, loading reads out of bounds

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
        EESCHEMA_JOBS_HANDLER handler( &engineKiway() );

        g_fpMissing.clear();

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

    if( !importProject.IsEmpty() && code == CLI::EXIT_CODES::OK && error.empty()
        && manager.GetProject( importProject ) && !manager.SaveProject( importProject ) )
    {
        error = "the project file could not be written";
    }

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    json out = { { "ok", code == CLI::EXIT_CODES::OK && error.empty() },
                 { "code", code },
                 { "messages", log.m_lines },
                 { "ms", emscripten_get_now() - t0 } };

    if( !error.empty() )
        out["error"] = error;

    // footprints a pin map named that are in no library the engine can see: the host fetches them into
    // FP_HOST_DIR and runs the job again
    if( !g_fpMissing.empty() )
    {
        json missing = json::array();

        for( const wxString& fp : g_fpMissing )
            missing.push_back( std::string( fp.ToUTF8() ) );

        out["footprints_missing"] = missing;
        out["footprint_dir"] = FP_HOST_DIR;
    }

    if( job )
    {
        json outputs = json::array();

        for( const JOB_OUTPUT& o : job->GetOutputs() )
            outputs.push_back( std::string( o.m_outputPath.ToUTF8() ) );

        out["outputs"] = outputs;

        // the board import renames its nets from this (the next step of a project import)
        if( JOB_SCH_IMPORT* imp = dynamic_cast<JOB_SCH_IMPORT*>( job.get() ) )
        {
            json map = json::object();

            for( const auto& [from, to] : imp->m_netNameMap )
                map[std::string( from.ToUTF8() )] = std::string( to.ToUTF8() );

            out["net_name_map"] = map;
        }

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
 *   { "fn": "sim", "request": { "op": "estimate", "input": "top.kicad_sch" } }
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
            else if( fn == "datasheet" )
                out = jx_datasheet( cmd.value( "request", json::object() ).dump().c_str() );
            else if( fn == "sim" )
                out = jx_sim( cmd.value( "request", json::object() ).dump().c_str() );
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
