/*
 * Junction engine: KiCad's board model, zone filler and DRC engine as one WebAssembly
 * module with a small C interface.  The web editor (and anything else that hosts wasm)
 * runs the same C++ the desktop app does, so a core feature is written once.
 *
 * The module holds one BOARD.  jx_load() reads it from file text once; after that
 * jx_apply() keeps it in step with the document by applying the same wire changes the
 * collaboration session carries (PCB_COLLAB::ApplyItemChange, the code the desktop
 * applies remote edits with), so an edit costs one item, not a reload.
 *
 * The headless runtime (the PGM_BASE subclass, the project-less board load and the
 * DRC run) is adapted from pcbjam's wasm/cli/pcb_convert_main.cpp
 * (https://github.com/atopile/pcbjam, forked from emergence-engineering/pcbjam),
 * which is free software under the GNU General Public License version 3, the same
 * licence as KiCad and this program.
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE.  See the GNU General Public License for more details.
 */

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_set>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
// The same engine as a native program (the junction_engine target): what the desktop's own
// build of this code answers, for comparing with the wasm module and timing it.
#include <chrono>
#include <iostream>
#include <bs_thread_pool.hpp>
#define EMSCRIPTEN_KEEPALIVE
static double emscripten_get_now()
{
    using namespace std::chrono;
    return duration<double, std::milli>( steady_clock::now().time_since_epoch() ).count();
}
#endif

#include <wx/filename.h>
#include <wx/image.h>
#include <wx/init.h>
#include <wx/string.h>

#include <base_screen.h>
#include <base_units.h>
#include <board.h>
#include <board_design_settings.h>
#include <collab/pcb_collab_sync.h>
#include <board_commit.h>
#include <board_loader.h>
#include <drawing_sheet/ds_proxy_view_item.h>
#include <teardrop/teardrop.h>
#include <tool/tool_manager.h>
#include <font/fontconfig.h>
#include <connectivity/connectivity_data.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_items.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_report.h>
#include <footprint.h>
#include <ki_exception.h>
#include <layer_ids.h>
#include <lset.h>
#include <libraries/library_manager.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcb_io/pcb_io_mgr.h>
#include <pcb_marker.h>
#include <build_version.h>
#include <string_utils.h>
#include <wildcards_and_files_ext.h>
#include <page_info.h>
#include <pgm_base.h>
#include <title_block.h>
#include <project.h>
#include <project/project_file.h>
#include <properties/property.h>
#include <properties/property_mgr.h>
#include <ratsnest/ratsnest_data.h>
#include <router/pns_headless_session.h>
#include <settings/settings_manager.h>
#include <widgets/report_severity.h>
#include <zone.h>
#include <zone_filler.h>

#include <nlohmann/json.hpp>

namespace
{
class ENGINE_PGM : public PGM_BASE
{
public:
    void MacOpenFile( const wxString& ) override {}
    void CreateSettingsManager() { m_settings_manager = std::make_unique<SETTINGS_MANAGER>(); }
#ifdef __EMSCRIPTEN__
    void CreateSingleton() { m_singleton.Init(); }
#else
    // KICAD_SINGLETON::Init is not exported from kicommon; the native twin makes the pool itself
    void CreateSingleton() { m_singleton.m_ThreadPool = new BS::priority_thread_pool( 1 ); }
#endif
    void CreateLibraryManager() { m_library_manager = std::make_unique<LIBRARY_MANAGER>(); }
};

BOARD*      g_board = nullptr;
std::string g_result;
int         g_threads = 1;
bool        g_connDirty = false; ///< the board changed in a way connectivity was not told of

/// The interactive router on g_board (made when first asked for, gone with the board).
std::unique_ptr<PNS_HEADLESS_SESSION> g_router;

/// Interface version: bumped when a jx_ function changes shape.  The host checks it.
/// 2: jx_apply keeps connectivity in step (and refuses while a route is in progress),
///    jx_ratsnest, jx_route.
const int   ENGINE_ABI = 2;

void trace( const char* aMsg )
{
    if( std::getenv( "JX_TRACE" ) )
        std::fprintf( stderr, "[engine] %s\n", aMsg );
}

SETTINGS_MANAGER& kiRuntime()
{
    static SETTINGS_MANAGER* s_manager = nullptr;

    if( !s_manager )
    {
        setenv( "KICAD_CONFIG_HOME", "/tmp/jx-config", 0 );

        // The thread pool size is latched by the first ADVANCED_CFG read.
        {
            wxFileName advCfg( wxString::FromUTF8( std::getenv( "KICAD_CONFIG_HOME" ) ),
                               wxS( "kicad_advanced" ) );

            if( !advCfg.DirExists() )
                advCfg.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

            if( FILE* f = std::fopen( advCfg.GetFullPath().ToUTF8(), "wb" ) )
            {
                std::fprintf( f, "MaximumThreads=%d\n", g_threads );
                std::fclose( f );
            }
        }

        trace( "runtime: pgm" );
        ENGINE_PGM* pgm = new ENGINE_PGM();
        SetPgm( pgm );
        trace( "runtime: settings manager" );
        pgm->CreateSettingsManager();
        trace( "runtime: thread pool" );
        pgm->CreateSingleton();
        trace( "runtime: library manager" );
        pgm->CreateLibraryManager();
        s_manager = &pgm->GetSettingsManager();
        trace( "runtime: ready" );
    }

    return *s_manager;
}

std::string jsonEscape( const wxString& aText )
{
    std::string out;

    for( unsigned char c : std::string( aText.ToUTF8() ) )
    {
        if( c == '"' || c == '\\' )
        {
            out += '\\';
            out += c;
        }
        else if( c < 0x20 )
        {
            char buf[8];
            std::snprintf( buf, sizeof( buf ), "\\u%04x", c );
            out += buf;
        }
        else
        {
            out += c;
        }
    }

    return out;
}
} // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE int jx_init( int aThreads )
{
    g_threads = aThreads > 0 ? aThreads : 1;

    if( !wxInitialize() )
        return 0;

    wxInitAllImageHandlers();
    kiRuntime();
    return 1;
}


EMSCRIPTEN_KEEPALIVE int jx_load( const char* aPath )
{
    wxFileName fn( wxString::FromUTF8( aPath ) );
    fn.MakeAbsolute();

    SETTINGS_MANAGER& manager = kiRuntime();

    wxFileName pro( fn );
    pro.SetExt( wxS( "kicad_pro" ) );

    // The settings manager keeps a project it has already loaded, by path, and every board the
    // host loads sits at the same path: without this the second board ran on the first one's
    // project file (rules, severities, net classes).
    g_router.reset();

    if( g_board )
    {
        g_board->ClearProject();
        delete g_board;
        g_board = nullptr;
    }

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    trace( "load: project" );
    // Active, so that it replaces the null project the unload left as Prj()
    // A KiCad 5 "<name>.pro" beside the board is migrated by the project loader, as on the desktop.
    wxFileName legacyPro( fn );
    legacyPro.SetExt( FILEEXT::LegacyProjectFileExtension );

    bool haveProject = pro.FileExists() || legacyPro.FileExists();

    manager.LoadProject( haveProject ? pro.GetFullPath() : wxString( wxEmptyString ), true, true );
    PROJECT& project = manager.Prj();

    BASE_SCREEN::m_DrawingSheetFileName = project.GetProjectFile().m_BoardDrawingSheetFile;

    trace( "load: board" );
    BOARD* brd = nullptr;

    try
    {
        // The loader the desktop's kicad-cli and API use: drawing sheet, DRC engine and rules,
        // exclusions, connectivity, net and component classes, tuning profiles.
        brd = BOARD_LOADER::Load( fn.GetFullPath(), PCB_IO_MGR::KICAD_SEXP, &project ).release();
    }
    catch( PARSE_ERROR& pe )
    {
        std::fprintf( stderr, "%s:%d:%d: error: %s\n", aPath, pe.lineNumber, pe.byteIndex,
                      (const char*) pe.ParseProblem().ToUTF8() );
        return 0;
    }
    catch( const IO_ERROR& ioe )
    {
        std::fprintf( stderr, "%s: error: %s\n", aPath, (const char*) ioe.Problem().ToUTF8() );
        return 0;
    }

    if( !brd )
        return 0;

    g_board = brd;
    g_connDirty = false;
    return 1;
}


/// The tool manager kicad-cli gives its headless jobs: no tools, no frame, only the board, so
/// BOARD_COMMIT can find its model.
static TOOL_MANAGER* toolManager()
{
    static TOOL_MANAGER* mgr = new TOOL_MANAGER();

    mgr->SetEnvironment( g_board, nullptr, nullptr, nullptr, nullptr );
    return mgr;
}


void syncConnectivity()
{
    if( g_board && g_connDirty )
    {
        g_board->BuildConnectivity();
        g_connDirty = false;
    }
}

/// The interface version and the KiCad version the module was built from.
EMSCRIPTEN_KEEPALIVE const char* jx_version()
{
    nlohmann::json out = { { "abi", ENGINE_ABI },
                           { "kicad", std::string( GetBuildVersion().ToUTF8() ) } };
    g_result = out.dump();
    return g_result.c_str();
}


/**
 * Apply wire changes to the loaded board: a JSON array of the change objects an op
 * carries ({ kind: ADDED | REMOVED | MODIFIED, id, sexpr?, netName?, ... }), in order.
 * Last writer wins, exactly as on the desktop.  Returns { applied, failed: [ids] }.
 *
 * The changes go through PCB_COLLAB::ApplyRemoteOp, the desktop's applier of a remote op, on a
 * board editor's commit: the push tells connectivity of each item and recalculates the ratsnest,
 * so neither is rebuilt for an edit.  Teardrops are left to the host, which sends them as
 * changes like everything else.
 *
 * While a route is in progress the board belongs to the router (its world points into it):
 * the call answers { busy: true } and applies nothing; the host sends the changes again once
 * the route has ended.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_apply( const char* aChangesJson )
{
    g_result = "{\"applied\":0,\"failed\":[]}";

    if( !g_board )
        return g_result.c_str();

    if( g_router && g_router->Active() )
    {
        g_result = "{\"applied\":0,\"failed\":[],\"busy\":true}";
        return g_result.c_str();
    }

    nlohmann::json changes = nlohmann::json::parse( aChangesJson, nullptr, false );

    if( changes.is_object() )
        changes = nlohmann::json::array( { changes } );

    if( !changes.is_array() )
        return g_result.c_str();

    int                      applied = 0;
    std::vector<std::string> failedIds;
    nlohmann::json           itemChanges = nlohmann::json::array();

    for( const nlohmann::json& change : changes )
    {
        if( PCB_COLLAB::IsDocPropsChange( change ) )
        {
            PAGE_INFO   page = g_board->GetPageSettings();
            TITLE_BLOCK title = g_board->GetTitleBlock();

            if( PCB_COLLAB::ReadDocProps( change["docProps"], page, title ) )
            {
                g_board->SetPageSettings( page );
                g_board->SetTitleBlock( title );
            }

            applied++;
        }
        else
        {
            itemChanges.push_back( change );
        }
    }

    if( !itemChanges.empty() )
    {
        // Connectivity has to be whole before it can be kept in step
        syncConnectivity();

        try
        {
            BOARD_COMMIT commit( toolManager(), true, false );

            // The board mirrors the document: a track keeps the net the document gives it, also
            // where it now touches another net's pad
            CN_CONNECTIVITY_ALGO::SetNetPropagation( false );
            PCB_COLLAB::ApplyRemoteOp( g_board, itemChanges, {}, toolManager(), nullptr, {}, wxEmptyString, &commit,
                                       SKIP_TEARDROPS | SKIP_SET_DIRTY, &failedIds );
            CN_CONNECTIVITY_ALGO::SetNetPropagation( true );
        }
        catch( ... )
        {
            CN_CONNECTIVITY_ALGO::SetNetPropagation( true );
            // The push itself failed: nothing is known of connectivity now
            g_connDirty = true;

            for( const nlohmann::json& change : itemChanges )
                failedIds.push_back( change.value( "id", "" ) );
        }

        applied += (int) itemChanges.size() - (int) failedIds.size();

        if( g_router )
            g_router->BoardChanged();
    }

    nlohmann::json out = { { "applied", std::max( applied, 0 ) }, { "failed", failedIds } };
    g_result = out.dump();
    return g_result.c_str();
}


/// One item as the wire fragment a change carries, or "" when the board has no such item.
EMSCRIPTEN_KEEPALIVE const char* jx_item( const char* aId )
{
    g_result.clear();

    if( !g_board )
        return g_result.c_str();

    BOARD_ITEM* item = g_board->ResolveItem( KIID( wxString::FromUTF8( aId ) ), true );

    if( item )
        g_result = PCB_COLLAB::FormatItemSexpr( item );

    return g_result.c_str();
}


/// How many items of each kind the board holds: the host compares it with its own
/// document to notice drift and reload.
/// The page wrote font files into the font folder: look there again.  The board has to be
/// loaded again afterwards, since its texts hold the fonts they were parsed with.
EMSCRIPTEN_KEEPALIVE void jx_fonts_changed()
{
    Fontconfig()->AddFontFiles( {} );
}


/// Debug aid for the sync tests: what the connectivity graph holds for one item.
EMSCRIPTEN_KEEPALIVE const char* jx_conn( const char* aId )
{
    g_result = "[]";

    if( !g_board )
        return g_result.c_str();

    syncConnectivity();

    BOARD_ITEM* item = g_board->ResolveItem( KIID( aId ), true );
    BOARD_CONNECTED_ITEM* citem = dynamic_cast<BOARD_CONNECTED_ITEM*>( item );

    if( !citem )
        return g_result.c_str();

    std::string out = "[";

    for( CN_ITEM* cn : g_board->GetConnectivity()->GetConnectivityAlgo()->ItemEntry( citem ).GetItems() )
    {
        for( CN_ITEM* other : cn->ConnectedItems() )
        {
            if( out.size() > 1 )
                out += ",";

            out += "\"" + std::string( other->Parent()->GetClass().ToUTF8() ) + " "
                   + std::string( other->Parent()->m_Uuid.AsString().ToUTF8() ) + " net "
                   + std::to_string( other->Parent()->GetNetCode() ) + ( other->Valid() ? "" : " INVALID" ) + "\"";
        }
    }

    g_result = out + "]";
    return g_result.c_str();
}



EMSCRIPTEN_KEEPALIVE const char* jx_counts()
{
    g_result = "{}";

    if( !g_board )
        return g_result.c_str();

    nlohmann::json out = { { "footprints", g_board->Footprints().size() },
                           { "tracks", g_board->Tracks().size() },
                           { "zones", g_board->Zones().size() },
                           { "drawings", g_board->Drawings().size() },
                           { "groups", g_board->Groups().size() },
                           { "nets", g_board->GetNetCount() } };
    g_result = out.dump();
    return g_result.c_str();
}


/// Refill every zone; returns a JSON summary of the fill, one row per zone and layer.
///
/// The steps are ZONE_FILLER_TOOL::FillAllZones( headless ), which is what kicad-cli's
/// --refill-zones runs.  aTeardrops != 0 rebuilds the teardrops first, as the desktop does; the
/// web editor passes 0 while it still rebuilds them itself and sends them through jx_apply().
EMSCRIPTEN_KEEPALIVE const char* jx_fill( int aTeardrops )
{
    g_result = "{}";

    if( !g_board )
        return g_result.c_str();

    syncConnectivity();

    double        t0 = emscripten_get_now();
    TOOL_MANAGER* toolMgr = toolManager();
    BOARD_COMMIT  commit( toolMgr );

    if( aTeardrops )
    {
        TEARDROP_MANAGER teardropMgr( g_board, toolMgr );
        teardropMgr.UpdateTeardrops( commit, nullptr, nullptr, true /* forceFullUpdate */ );
    }

    g_board->IncrementTimeStamp(); // Clear caches

    std::vector<ZONE*> zones;

    for( ZONE* zone : g_board->Zones() )
        zones.push_back( zone );

    ZONE_FILLER filler( g_board, &commit );
    bool        ok = filler.Fill( zones );

    if( ok )
    {
        // No GENERATOR_TOOL in a headless run, so no generator is regenerated here (as kicad-cli).
        g_board->OnZonesFilled( zones );
        commit.Push( _( "Fill Zone(s)" ), SKIP_CONNECTIVITY | ZONE_FILL_OP );
    }
    else
    {
        commit.Revert();
    }

    double t1 = emscripten_get_now();
    g_board->BuildConnectivity();
    g_connDirty = false;
    double t2 = emscripten_get_now();

    if( g_router )
        g_router->BoardChanged();

    char buf[512];
    std::snprintf( buf, sizeof( buf ), "{\"ok\":%s,\"fill_ms\":%.1f,\"connectivity_ms\":%.1f,\"zones\":[",
                   ok ? "true" : "false", t1 - t0, t2 - t1 );
    g_result = buf;
    bool first = true;

    for( ZONE* zone : zones )
    {
        if( zone->GetIsRuleArea() )
            continue;

        for( PCB_LAYER_ID layer : zone->GetLayerSet() )
        {
            std::shared_ptr<SHAPE_POLY_SET> fill = zone->GetFilledPolysList( layer );

            if( !fill )
                continue;

            int holes = 0;

            for( int ii = 0; ii < fill->OutlineCount(); ++ii )
                holes += fill->HoleCount( ii );

            std::snprintf( buf, sizeof( buf ),
                           "%s{\"uuid\":\"%s\",\"net\":\"%s\",\"layer\":\"%s\",\"outlines\":%d,"
                           "\"holes\":%d,\"verts\":%d,\"area_mm2\":%.6f}",
                           first ? "" : ",", (const char*) zone->m_Uuid.AsString().ToUTF8(),
                           jsonEscape( zone->GetNetname() ).c_str(),
                           (const char*) LSET::Name( layer ).ToUTF8(), fill->OutlineCount(), holes,
                           fill->TotalVertices(), fill->Area() / 1e12 );
            g_result += buf;
            first = false;
        }
    }

    g_result += "]}";
    return g_result.c_str();
}


/// Every copper zone as a whole-item wire change (fill included), the op the desktop sends
/// after a fill.  The host applies them to its document and sends them to the session.
EMSCRIPTEN_KEEPALIVE const char* jx_zone_changes()
{
    g_result = "[]";

    if( !g_board )
        return g_result.c_str();

    nlohmann::json out = nlohmann::json::array();

    for( ZONE* zone : g_board->Zones() )
    {
        if( zone->GetIsRuleArea() )
            continue;

        out.push_back( { { "kind", "MODIFIED" },
                         { "id", std::string( zone->m_Uuid.AsString().ToUTF8() ) },
                         { "typeName", "ZONE" },
                         { "sexpr", PCB_COLLAB::FormatItemSexpr( zone ) },
                         { "netName", std::string( zone->GetNetname().ToUTF8() ) } } );
    }

    g_result = out.dump();
    return g_result.c_str();
}


/// Run DRC the way kicad-cli's drc job does and write KiCad's JSON report to aOutPath.
/// aUnits: 0 mm, 1 in, 2 mils (the report's units, as kicad-cli --units).
EMSCRIPTEN_KEEPALIVE const char* jx_drc( const char* aOutPath, int aAllTrackErrors, int aUnits )
{
    g_result = "{}";

    if( !g_board )
        return g_result.c_str();

    syncConnectivity();

    EDA_UNITS units = aUnits == 1 ? EDA_UNITS::INCH : aUnits == 2 ? EDA_UNITS::MILS : EDA_UNITS::MM;

    BOARD*                 brd = g_board;
    BOARD_DESIGN_SETTINGS& bds = brd->GetDesignSettings();

    // No footprint libraries and no schematic in this module.
    bds.m_DRCSeverities[DRCE_LIB_FOOTPRINT_ISSUES] = RPT_SEVERITY_IGNORE;
    bds.m_DRCSeverities[DRCE_LIB_FOOTPRINT_MISMATCH] = RPT_SEVERITY_IGNORE;

    std::shared_ptr<DRC_ENGINE> drcEngine = bds.m_DRCEngine;

    // PCBNEW_JOBS_HANDLER::JobExportDrc from here on.
    if( !drcEngine->RulesValid() )
    {
        try
        {
            drcEngine->InitEngine( brd->GetDesignRulesPath() );
        }
        catch( const PARSE_ERROR& error )
        {
            nlohmann::json err = { { "ok", false }, { "error", std::string( error.What().ToUTF8() ) } };
            g_result = err.dump();
            return g_result.c_str();
        }
    }

    static std::unique_ptr<DS_PROXY_VIEW_ITEM> drawingSheet;

    drawingSheet = std::make_unique<DS_PROXY_VIEW_ITEM>( pcbIUScale, &brd->GetPageSettings(), brd->GetProject(),
                                                         &brd->GetTitleBlock(), &brd->GetProperties() );
    drawingSheet->SetSheetName( std::string() );
    drawingSheet->SetSheetPath( std::string() );
    drawingSheet->SetIsFirstPage( true );
    drawingSheet->SetFileName( TO_UTF8( brd->GetFileName() ) );

    wxString currentVariant = brd->GetCurrentVariant();
    drawingSheet->SetVariantName( TO_UTF8( currentVariant ) );
    drawingSheet->SetVariantDesc( TO_UTF8( brd->GetVariantDescription( currentVariant ) ) );
    drcEngine->SetDrawingSheet( drawingSheet.get() );

    BOARD_COMMIT commit( toolManager() );

    drcEngine->SetViolationHandler(
            [&]( const std::shared_ptr<DRC_ITEM>& aItem, const VECTOR2I& aPos, int aLayer,
                 const std::function<void( PCB_MARKER* )>& aPathGenerator )
            {
                PCB_MARKER* marker = new PCB_MARKER( aItem, aPos, aLayer );
                aPathGenerator( marker );
                commit.Add( marker );
            } );

    double t0 = emscripten_get_now();
    brd->RecordDRCExclusions();
    brd->DeleteMARKERs( true, true );
    drcEngine->RunTests( units, aAllTrackErrors != 0, false );
    drcEngine->ClearViolationHandler();
    commit.Push( _( "DRC" ), SKIP_UNDO | SKIP_SET_DIRTY );
    brd->ResolveDRCExclusions( false );
    double t1 = emscripten_get_now();

    auto markersProvider = std::make_shared<DRC_ITEMS_PROVIDER>(
            brd, MARKER_BASE::MARKER_DRC, MARKER_BASE::MARKER_DRAWING_SHEET );
    auto ratsnestProvider = std::make_shared<DRC_ITEMS_PROVIDER>( brd, MARKER_BASE::MARKER_RATSNEST );
    auto fpWarningsProvider = std::make_shared<DRC_ITEMS_PROVIDER>( brd, MARKER_BASE::MARKER_PARITY );

    // kicad-cli --severity-all: excluded markers are listed too, flagged "excluded" with their comment
    const int severities = RPT_SEVERITY_ERROR | RPT_SEVERITY_WARNING | RPT_SEVERITY_EXCLUSION;

    markersProvider->SetSeverities( severities );
    ratsnestProvider->SetSeverities( severities );
    fpWarningsProvider->SetSeverities( severities );

    DRC_REPORT reportWriter( brd, units, markersProvider, ratsnestProvider, fpWarningsProvider );
    bool       wrote = reportWriter.WriteJsonReport( wxString::FromUTF8( aOutPath ) );

    char buf[256];
    std::snprintf( buf, sizeof( buf ),
                   "{\"ok\":%s,\"drc_ms\":%.1f,\"errors\":%d,\"warnings\":%d,\"unconnected\":%d}",
                   wrote ? "true" : "false", t1 - t0, markersProvider->GetCount( RPT_SEVERITY_ERROR ),
                   markersProvider->GetCount( RPT_SEVERITY_WARNING ), ratsnestProvider->GetCount() );
    g_result = buf;
    return g_result.c_str();
}


/**
 * The ratsnest as it stands: { names: { netcode: name }, edges: [ netcode, x1, y1, x2, y2,
 * visible, ... ] } in internal units, one row of six numbers per missing connection.  It is the
 * connectivity graph's own (RN_NET), the lines the desktop draws.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_ratsnest()
{
    g_result = "{\"names\":{},\"edges\":[]}";

    if( !g_board )
        return g_result.c_str();

    syncConnectivity();

    std::shared_ptr<CONNECTIVITY_DATA> connectivity = g_board->GetConnectivity();
    nlohmann::json                     names = nlohmann::json::object();
    nlohmann::json                     edges = nlohmann::json::array();

    for( int net = 1; net < connectivity->GetNetCount(); ++net )
    {
        RN_NET* rnNet = connectivity->GetRatsnestForNet( net );

        if( !rnNet )
            continue;

        bool any = false;

        for( const CN_EDGE& edge : rnNet->GetEdges() )
        {
            if( !edge.GetSourceNode() || !edge.GetTargetNode() )
                continue;

            const VECTOR2I a = edge.GetSourcePos();
            const VECTOR2I b = edge.GetTargetPos();

            edges.push_back( net );
            edges.push_back( a.x );
            edges.push_back( a.y );
            edges.push_back( b.x );
            edges.push_back( b.y );
            edges.push_back( edge.IsVisible() ? 1 : 0 );
            any = true;
        }

        if( any )
        {
            if( NETINFO_ITEM* info = g_board->FindNet( net ) )
                names[std::to_string( net )] = std::string( info->GetNetname().ToUTF8() );
        }
    }

    nlohmann::json out = { { "names", std::move( names ) },
                           { "edges", std::move( edges ) },
                           { "unconnected", connectivity->GetUnconnectedCount( false ) } };
    g_result = out.dump();
    return g_result.c_str();
}


/**
 * KiCad's interactive router (push and shove) on the loaded board, one command per call:
 * a JSON object { op, x, y, ... } answered with the router's state, what it shows, and, when
 * a command committed, the wire changes the host's document takes.  The ops and the answer
 * are PNS_HEADLESS_SESSION's (pcbnew/router/pns_headless_session.cpp): start, move, fix,
 * finish, cancel, undo, via, layer, posture, sizes, continue, attemptFinish, drag, hover,
 * path.  Lengths are internal units; layers are names.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_route( const char* aCommandJson )
{
    g_result = "{\"ok\":false,\"error\":\"no board\"}";

    if( !g_board )
        return g_result.c_str();

    nlohmann::json cmd = nlohmann::json::parse( aCommandJson, nullptr, false );

    if( !cmd.is_object() )
    {
        g_result = "{\"ok\":false,\"error\":\"not a command\"}";
        return g_result.c_str();
    }

    syncConnectivity();

    if( !g_router )
        g_router = std::make_unique<PNS_HEADLESS_SESSION>( g_board, toolManager() );

    try
    {
        g_result = g_router->Run( cmd ).dump();
    }
    catch( const std::exception& e )
    {
        // The router's state is unknown: start over from the board
        g_router.reset();
        g_connDirty = true;

        nlohmann::json err = { { "ok", false }, { "error", e.what() }, { "state", "idle" }, { "reset", true } };
        g_result = err.dump();
    }

    return g_result.c_str();
}


/// The named forms of jx_route's first commands, for hosts that bind functions and not JSON.
EMSCRIPTEN_KEEPALIVE const char* jx_route_start( int aX, int aY, const char* aOptionsJson )
{
    nlohmann::json cmd = nlohmann::json::parse( aOptionsJson ? aOptionsJson : "{}", nullptr, false );

    if( !cmd.is_object() )
        cmd = nlohmann::json::object();

    cmd["op"] = "start";
    cmd["x"] = aX;
    cmd["y"] = aY;
    return jx_route( cmd.dump().c_str() );
}


EMSCRIPTEN_KEEPALIVE const char* jx_route_move( int aX, int aY )
{
    nlohmann::json cmd = { { "op", "move" }, { "x", aX }, { "y", aY } };
    return jx_route( cmd.dump().c_str() );
}


EMSCRIPTEN_KEEPALIVE const char* jx_route_fix( int aX, int aY, int aFinish )
{
    nlohmann::json cmd = { { "op", aFinish ? "finish" : "fix" }, { "x", aX }, { "y", aY } };
    return jx_route( cmd.dump().c_str() );
}


EMSCRIPTEN_KEEPALIVE const char* jx_route_cancel()
{
    return jx_route( "{\"op\":\"cancel\"}" );
}


/// Write the board (with its current fills) back as a .kicad_pcb.
EMSCRIPTEN_KEEPALIVE int jx_save( const char* aPath )
{
    if( !g_board )
        return 0;

    try
    {
        PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( aPath ), *g_board );
    }
    catch( const IO_ERROR& ioe )
    {
        std::fprintf( stderr, "save: %s\n", (const char*) ioe.Problem().ToUTF8() );
        return 0;
    }

    return 1;
}

} // extern "C"

#ifdef __EMSCRIPTEN__
int main()
{
    return 0;
}
#else
/**
 * The native engine: one JSON command per line on stdin, one line of answer on stdout.
 *
 *   { "fn": "load", "path": "board.kicad_pcb" }      1 / 0
 *   { "fn": "apply", "changes": [ ... ] }            jx_apply's answer
 *   { "fn": "route", "cmd": { "op": ... } }          jx_route's answer
 *   { "fn": "ratsnest" } / "counts" / "fill" / "zone_changes" / "version"
 *   { "fn": "drc", "path": "out.json", "allTrackErrors": false, "units": 0 }
 *   { "fn": "save", "path": "out.kicad_pcb" }        1 / 0
 *   { "fn": "item", "id": "<uuid>" }                 { "sexpr": "..." }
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
            nlohmann::json cmd = nlohmann::json::parse( line );
            std::string    fn = cmd.value( "fn", std::string() );
            std::string    path = cmd.value( "path", std::string() );

            if( fn == "load" )
                out = std::to_string( jx_load( path.c_str() ) );
            else if( fn == "apply" )
                out = jx_apply( cmd.value( "changes", nlohmann::json::array() ).dump().c_str() );
            else if( fn == "route" )
                out = jx_route( cmd.value( "cmd", nlohmann::json::object() ).dump().c_str() );
            else if( fn == "ratsnest" )
                out = jx_ratsnest();
            else if( fn == "counts" )
                out = jx_counts();
            else if( fn == "version" )
                out = jx_version();
            else if( fn == "fill" )
                out = jx_fill( cmd.value( "teardrops", 1 ) );
            else if( fn == "zone_changes" )
                out = jx_zone_changes();
            else if( fn == "drc" )
                out = jx_drc( path.c_str(), cmd.value( "allTrackErrors", false ) ? 1 : 0, cmd.value( "units", 0 ) );
            else if( fn == "save" )
                out = std::to_string( jx_save( path.c_str() ) );
            else if( fn == "item" )
                out = nlohmann::json( { { "sexpr", jx_item( cmd.value( "id", std::string() ).c_str() ) } } ).dump();
            else
                out = "{\"error\":\"unknown fn\"}";
        }
        catch( const std::exception& e )
        {
            out = nlohmann::json( { { "error", e.what() } } ).dump();
        }

        std::cout << out << std::endl;
    }

    return 0;
}
#endif
