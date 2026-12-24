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

#include <clocale>
#include <cstdlib>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_set>

#include <wx/filename.h>
#include <wx/image.h>
#include <wx/init.h>
#include <wx/string.h>

#include <base_screen.h>
#include <base_units.h>
#include <board.h>
#include <pcb_track.h>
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
#include <pad.h>
#include <ki_exception.h>
#include <layer_ids.h>
#include <lset.h>
#include <libraries/library_manager.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcb_io/pcb_io_mgr.h>
#include <pcb_marker.h>
#include <pcb_shape.h>
#include <drc/drc_rule.h>
#include <autorouter/spread_footprints.h>
#include <component_classes/component_class_manager.h>
#include <netlist_reader/board_netlist_updater.h>
#include <netlist_reader/netlist_reader.h>
#include <netlist_reader/pcb_netlist.h>
#include <netlist_reader/pcb_netlist_utils.h>
#include <map>
#include <set>
#include <algorithm>
#include <chrono>
#include <iostream>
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

#include <junction_engine/job_util.h>
#include <junction_engine/runtime.h>

#include "engine_jobs.h"
#include <pcbnew_settings.h>
#include <footprint_editor_settings.h>
#include <settings/cvpcb_settings.h>
#include <pcb_plotter.h>
#include <pcb_plot_params.h>
#include <settings/color_settings.h>
#include <lset.h>
#include <analysis/analysis_json.h>
#include <analysis/analysis_job.h>

using JX::kiRuntime;
using JX::trace;

namespace
{
BOARD*      g_board = nullptr;
std::string g_result;
bool        g_connDirty = false; ///< the board changed in a way connectivity was not told of

/// The interactive router on g_board (made when first asked for, gone with the board).
std::unique_ptr<PNS_HEADLESS_SESSION> g_router;

/// Interface version: bumped when a jx_ function changes shape.  The host checks it.
/// 2: jx_apply keeps connectivity in step (and refuses while a route is in progress),
///    jx_ratsnest, jx_route.
/// 3: jx_job (exporters, importers, format conversion), jx_netlist (update from a netlist).
/// 4: route ops (routeSelected, tune, regenerate), jx_teardrops, jx_drag_ratsnest.
/// 5: jx_markers (the last DRC's markers whole, for the desktop to show as its own).
const int   ENGINE_ABI = 5;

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
static void endDragRatsnest();

EMSCRIPTEN_KEEPALIVE int jx_init( int aThreads )
{
    JX::Threads() = aThreads > 0 ? aThreads : 1;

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

    // What IFACE::OnKifaceStart registers for a kicad-cli run: the jobs read the editors' settings
    // (their defaults here: the engine keeps no settings files of its own).
    SETTINGS_MANAGER& manager = kiRuntime();

    manager.RegisterSettings( new PCBNEW_SETTINGS );
    manager.RegisterSettings( new FOOTPRINT_EDITOR_SETTINGS );
    manager.RegisterSettings( new CVPCB_SETTINGS );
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
    endDragRatsnest();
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
                           { "kicad", std::string( GetBuildVersion().ToUTF8() ) },
                           { "jobs", EngineJobTypes() },
                           { "analyses", ANALYSIS::AnalysisKinds() } };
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
 * so neither is rebuilt for an edit.
 *
 * The argument may also be { changes: [...], local: true }: the person's own edit, which
 * rebuilds the teardrops of the copper it touches as the desktop's commit does; the answer then
 * carries those teardrops as wire changes ({ changes: [...] }) for the host to apply and send
 * with the edit.  A remote op is not local: its teardrops come with it.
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
    bool           local = false;

    if( changes.is_object() && changes.contains( "changes" ) )
    {
        local = changes.value( "local", false );
        changes = nlohmann::json( changes["changes"] );
    }

    if( changes.is_object() )
        changes = nlohmann::json::array( { changes } );

    if( !changes.is_array() )
        return g_result.c_str();

    int                      applied = 0;
    std::vector<std::string> failedIds;
    nlohmann::json           itemChanges = nlohmann::json::array();
    nlohmann::json           teardrops = nlohmann::json::array();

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
        // A drag's dynamic ratsnest points into the items: the move it showed has landed
        endDragRatsnest();

        // Connectivity has to be whole before it can be kept in step
        syncConnectivity();

        try
        {
            BOARD_COMMIT          commit( toolManager(), true, false );
            std::map<KIID, ZONE*> teardropsBefore;

            if( local )
                teardropsBefore = SnapshotTeardrops( g_board );

            // The board mirrors the document: a track keeps the net the document gives it, also
            // where it now touches another net's pad
            CN_CONNECTIVITY_ALGO::SetNetPropagation( false );
            PCB_COLLAB::ApplyRemoteOp( g_board, itemChanges, {}, toolManager(), nullptr, {}, wxEmptyString, &commit,
                                       ( local ? 0 : SKIP_TEARDROPS ) | SKIP_SET_DIRTY, &failedIds );
            CN_CONNECTIVITY_ALGO::SetNetPropagation( true );

            if( local )
            {
                // A teardrop the edit itself names is the document's, not a rebuild
                std::set<KIID> seen;

                for( const nlohmann::json& change : itemChanges )
                    seen.insert( KIID( change.value( "id", std::string() ) ) );

                ReportTeardrops( g_board, teardropsBefore, seen, teardrops );
            }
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

    if( !teardrops.empty() )
        out["changes"] = std::move( teardrops );

    g_result = out.dump();
    return g_result.c_str();
}


/**
 * Teardrops > Add / Remove / Rebuild on the whole board (TEARDROP_MANAGER, as the desktop's
 * teardrop dialog and its Edit menu run it): { op: "rebuild" | "remove" }.  The pads' and vias'
 * own teardrop settings are the document's (the host sends those as edits first).  Answered with
 * the teardrop zones it added and removed as wire changes.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_teardrops( const char* aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !g_board )
    {
        g_result = "{\"ok\":false,\"error\":\"no board is open\"}";
        return g_result.c_str();
    }

    if( g_router && g_router->Active() )
    {
        g_result = "{\"ok\":false,\"busy\":true}";
        return g_result.c_str();
    }

    syncConnectivity();

    std::string    op = request.is_object() ? request.value( "op", std::string( "rebuild" ) ) : "rebuild";
    nlohmann::json changes = nlohmann::json::array();

    RebuildTeardrops( g_board, toolManager(), op, changes );

    if( g_router )
        g_router->BoardChanged();

    nlohmann::json out = { { "ok", true }, { "changes", std::move( changes ) } };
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


/// The teardrops the last jx_fill( 1 ) added and removed, for jx_zone_changes.
static nlohmann::json g_fillTeardrops = nlohmann::json::array();
static std::set<std::string> g_fillTeardropsAdded;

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

    std::map<KIID, ZONE*> teardropsBefore;

    g_fillTeardrops = nlohmann::json::array();
    g_fillTeardropsAdded.clear();

    if( aTeardrops )
    {
        teardropsBefore = SnapshotTeardrops( g_board );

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

    if( aTeardrops )
    {
        // What the rebuild added goes out with the fills (as ADDED); what it took away as REMOVED
        std::set<KIID> seen;
        nlohmann::json td = nlohmann::json::array();

        ReportTeardrops( g_board, teardropsBefore, seen, td );

        for( nlohmann::json& change : td )
        {
            if( change.value( "kind", std::string() ) == "ADDED" )
                g_fillTeardropsAdded.insert( change.value( "id", std::string() ) );
            else
                g_fillTeardrops.push_back( std::move( change ) );
        }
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

    // The teardrops a fill with teardrops took away come first
    nlohmann::json out = g_fillTeardrops;

    g_fillTeardrops = nlohmann::json::array();

    for( ZONE* zone : g_board->Zones() )
    {
        if( zone->GetIsRuleArea() )
            continue;

        std::string id( zone->m_Uuid.AsString().ToUTF8() );

        out.push_back( { { "kind", g_fillTeardropsAdded.count( id ) ? "ADDED" : "MODIFIED" },
                         { "id", id },
                         { "typeName", "ZONE" },
                         { "sexpr", PCB_COLLAB::FormatItemSexpr( zone ) },
                         { "netName", std::string( zone->GetNetname().ToUTF8() ) } } );
    }

    g_fillTeardropsAdded.clear();
    g_result = out.dump();
    return g_result.c_str();
}


/// Run DRC the way kicad-cli's drc job does and write KiCad's JSON report to aOutPath.
/// aUnits: 0 mm, 1 in, 2 mils, 3 um, 4 cm (the report's and the markers' units, as kicad-cli --units).
EMSCRIPTEN_KEEPALIVE const char* jx_drc( const char* aOutPath, int aAllTrackErrors, int aUnits )
{
    g_result = "{}";

    if( !g_board )
        return g_result.c_str();

    syncConnectivity();

    EDA_UNITS units = aUnits == 1   ? EDA_UNITS::INCH
                      : aUnits == 2 ? EDA_UNITS::MILS
                      : aUnits == 3 ? EDA_UNITS::UM
                      : aUnits == 4 ? EDA_UNITS::CM
                                    : EDA_UNITS::MM;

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


} // extern "C"

/// One marker as jx_markers lists it (null when it is not a DRC marker).
static nlohmann::json markerJson( PCB_MARKER* marker, DRC_ENGINE* drcEngine )
{
    std::shared_ptr<DRC_ITEM> item = std::static_pointer_cast<DRC_ITEM>( marker->GetRCItem() );

    if( !item )
        return nullptr;

    nlohmann::json m;
    m["code"] = item->GetErrorCode();
    m["key"] = std::string( item->GetSettingsKey().ToUTF8() );
    m["msg"] = std::string( item->GetErrorMessage( false ).ToUTF8() );
    m["items"] = nlohmann::json::array();

    for( const KIID& id : item->GetIDs() )
        m["items"].push_back( std::string( id.AsString().ToUTF8() ) );
    m["x"] = marker->GetPos().x;
    m["y"] = marker->GetPos().y;
    m["layer"] = marker->GetMarkerType() == MARKER_BASE::MARKER_DRAWING_SHEET ? (int) LAYER_DRAWINGSHEET
                                                                                : (int) marker->GetLayer();
    m["type"] = (int) marker->GetMarkerType();
    m["excluded"] = marker->IsExcluded();
    m["comment"] = std::string( marker->GetComment().ToUTF8() );

    if( DRC_RULE* rule = item->GetViolatingRule() )
    {
        m["rule"] = std::string( rule->m_Name.ToUTF8() );
        m["ruleIndex"] = drcEngine ? drcEngine->RuleIndex( rule ) : -1;
        m["ruleSeverity"] = (int) rule->m_Severity;
        m["ruleSource"] = (int) rule->GetImplicitSource();
    }

    const std::vector<PCB_SHAPE>& path = marker->GetPath();

    if( !path.empty() )
    {
        nlohmann::json shapes = nlohmann::json::array();

        for( const PCB_SHAPE& sh : path )
        {
            nlohmann::json j = { { "shape", (int) sh.GetShape() },
                                 { "x1", sh.GetStart().x }, { "y1", sh.GetStart().y },
                                 { "x2", sh.GetEnd().x }, { "y2", sh.GetEnd().y },
                                 { "w", sh.GetWidth() }, { "layer", (int) sh.GetLayer() } };

            if( sh.GetShape() == SHAPE_T::ARC )
            {
                j["mx"] = sh.GetArcMid().x;
                j["my"] = sh.GetArcMid().y;
            }
            else if( sh.GetShape() == SHAPE_T::CIRCLE )
            {
                j["mx"] = sh.GetCenter().x;
                j["my"] = sh.GetCenter().y;
            }

            shapes.push_back( std::move( j ) );
        }

        m["path"] = { { "shapes", shapes },
                      { "x1", marker->GetPathStart().x }, { "y1", marker->GetPathStart().y },
                      { "x2", marker->GetPathEnd().x }, { "y2", marker->GetPathEnd().y } };
    }

    return m;
}

extern "C" {

/**
 * The markers the last jx_drc left on the board, whole: everything the desktop's DRC_TOOL needs to make the same
 * markers on its own board (the JSON report drops the marker's place, layer and path, and the rule it names).
 * [ { code, key, msg, items: [uuids], x, y (IU), layer, type, excluded, comment, rule, ruleIndex, ruleSeverity,
 *     ruleSource,
 *     path: { shapes: [ { shape, x1, y1, x2, y2, mx, my, w, layer } ], x1, y1, x2, y2 } } ]
 * ruleIndex is the rule's place in the DRC engine's rule list (names repeat; the desktop compiles the same list), or
 * -1 for a rule a test made for itself (the solder mask bridge test's).
 */
EMSCRIPTEN_KEEPALIVE const char* jx_markers()
{
    g_result = "[]";

    if( !g_board )
        return g_result.c_str();

    DRC_ENGINE*    drcEngine = g_board->GetDesignSettings().m_DRCEngine.get();
    nlohmann::json out = nlohmann::json::array();

    for( PCB_MARKER* marker : g_board->Markers() )
    {
        nlohmann::json m = markerJson( marker, drcEngine );

        if( !m.is_null() )
            out.push_back( std::move( m ) );
    }

    g_result = out.dump();
    return g_result.c_str();
}


/**
 * The ratsnest as it stands: { names: { netcode: name }, edges: [ netcode, x1, y1, x2, y2,
 * visible, ... ], ends: [ [id, key, layers] of each edge's source, then of its target, ... ] } in
 * internal units, one row of six numbers per missing connection.  It is the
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
    nlohmann::json                     ends = nlohmann::json::array();

    // Each end's item: [ item id (a pad's footprint), key (a pad as "<footprint id>#<pad index>"),
    // its copper layers ], for the host's per-item ratsnest switches and layer visibility
    auto endOf = []( const BOARD_CONNECTED_ITEM* aItem ) -> nlohmann::json
    {
        if( !aItem )
            return nlohmann::json::array( { "", "", nlohmann::json::array() } );

        nlohmann::json layers = nlohmann::json::array();

        LSET copper = aItem->GetLayerSet() & LSET::AllCuMask();

        for( PCB_LAYER_ID layer : copper.Seq() )
            layers.push_back( std::string( LSET::Name( layer ).ToUTF8() ) );

        if( aItem->Type() == PCB_PAD_T )
        {
            if( const FOOTPRINT* fp = aItem->GetParentFootprint() )
            {
                int index = 0;

                for( const PAD* pad : fp->Pads() )
                {
                    if( pad == aItem )
                        break;

                    index++;
                }

                std::string fpId = fp->m_Uuid.AsStdString();
                return nlohmann::json::array( { fpId, fpId + "#" + std::to_string( index ), layers } );
            }
        }

        std::string id = aItem->m_Uuid.AsStdString();
        return nlohmann::json::array( { id, id, layers } );
    };

    // Where several items of the cluster end on the edge's point, KiCad's choice of anchor follows
    // heap order; name one the same way every time: a pad first, then the lowest id
    auto canonicalEnd = []( const CN_ANCHOR& aAnchor ) -> BOARD_CONNECTED_ITEM*
    {
        BOARD_CONNECTED_ITEM* best = aAnchor.Parent();

        if( !aAnchor.GetCluster() )
            return best;

        auto better = []( BOARD_CONNECTED_ITEM* a, BOARD_CONNECTED_ITEM* b )
        {
            bool padA = a->Type() == PCB_PAD_T, padB = b->Type() == PCB_PAD_T;

            if( padA != padB )
                return padA;

            if( a->Type() != b->Type() )
                return a->Type() < b->Type();

            // by geometry before the id: ids of items the router just made are random
            auto key = []( BOARD_CONNECTED_ITEM* i )
            {
                VECTOR2I s = i->GetPosition(), e = s;

                if( PCB_TRACK* t = dynamic_cast<PCB_TRACK*>( i ) )
                {
                    s = t->GetStart();
                    e = t->GetEnd();
                }

                return std::make_tuple( s.x, s.y, e.x, e.y, (int) i->GetLayer(), i->GetNetCode() );
            };

            if( key( a ) != key( b ) )
                return key( a ) < key( b );

            return a->m_Uuid.AsString() < b->m_Uuid.AsString();
        };

        for( CN_ITEM* item : *aAnchor.GetCluster() )
        {
            if( !item || !item->Valid() || !item->Parent() )
                continue;

            for( const std::shared_ptr<CN_ANCHOR>& other : item->Anchors() )
            {
                if( other->Pos() == aAnchor.Pos() && better( item->Parent(), best ) )
                    best = item->Parent();
            }
        }

        return best;
    };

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
            ends.push_back( endOf( canonicalEnd( *edge.GetSourceNode() ) ) );
            ends.push_back( endOf( canonicalEnd( *edge.GetTargetNode() ) ) );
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
                           { "ends", std::move( ends ) },
                           { "unconnected", connectivity->GetUnconnectedCount( false ) } };
    g_result = out.dump();
    return g_result.c_str();
}


/**
 * The ratsnest of items being moved (the move tool's dynamic ratsnest, EDIT_TOOL / the collab
 * ghost): { ids, dx, dy } in internal units, the offset from where the items are on the board.
 * The first call for a set of ids takes them out of the static ratsnest (BlockRatsnestItems);
 * { end: true } puts them back.  Answered with { edges: [ netcode, x1, y1, x2, y2, ... ] } (the
 * dynamic lines, the moved side already offset) and the static ratsnest's edges as jx_ratsnest
 * gives them, the blocked ones marked hidden.
 */
static std::unique_ptr<CONNECTIVITY_DATA> g_dragData;
static std::vector<BOARD_ITEM*>           g_dragItems;
static std::vector<std::string>           g_dragIds;
static VECTOR2I                           g_dragOffset;

static void endDragRatsnest()
{
    if( g_board && g_dragData )
        g_board->GetConnectivity()->ClearLocalRatsnest();

    g_dragData.reset();
    g_dragItems.clear();
    g_dragIds.clear();
    g_dragOffset = VECTOR2I( 0, 0 );
}


EMSCRIPTEN_KEEPALIVE const char* jx_drag_ratsnest( const char* aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );
    g_result = "{\"edges\":[]}";

    if( !g_board || !request.is_object() )
        return g_result.c_str();

    if( request.value( "end", false ) )
    {
        endDragRatsnest();
        return g_result.c_str();
    }

    syncConnectivity();

    std::vector<std::string> ids;

    if( request.contains( "ids" ) && request["ids"].is_array() )
    {
        for( const nlohmann::json& id : request["ids"] )
        {
            if( id.is_string() )
                ids.push_back( id.get<std::string>() );
        }
    }

    std::shared_ptr<CONNECTIVITY_DATA> conn = g_board->GetConnectivity();

    if( ids != g_dragIds || !g_dragData )
    {
        endDragRatsnest();

        for( const std::string& id : ids )
        {
            if( BOARD_ITEM* item = g_board->ResolveItem( KIID( id ), true ) )
                g_dragItems.push_back( item );
        }

        if( g_dragItems.empty() )
            return g_result.c_str();

        g_dragIds = ids;
        g_dragData = std::make_unique<CONNECTIVITY_DATA>( conn, g_dragItems, true );
        conn->BlockRatsnestItems( g_dragItems );
    }

    VECTOR2I offset( request.value( "dx", 0 ), request.value( "dy", 0 ) );

    g_dragData->Move( offset - g_dragOffset );
    g_dragOffset = offset;
    conn->ComputeLocalRatsnest( g_dragItems, g_dragData.get() );

    nlohmann::json edges = nlohmann::json::array();

    for( const RN_DYNAMIC_LINE& line : conn->GetLocalRatsnest() )
    {
        edges.push_back( line.netCode );
        edges.push_back( line.a.x );
        edges.push_back( line.a.y );
        edges.push_back( line.b.x );
        edges.push_back( line.b.y );
    }

    nlohmann::json out = { { "edges", std::move( edges ) } };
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


/**
 * Run one of KiCad's board jobs: a fabrication export, an import from another tool, a format
 * conversion (engine_jobs.h has the request and the answer).
 *
 * With no "input" the job runs on the open board as it is now.  The job handler loads the board
 * it works on itself, with its project as the active one, and the settings manager holds one
 * active project: so the open board is written to its file and let go first, and read back when
 * the job has ended.  A route in progress is dropped, as a board reload drops it.
 */
/**
 * File > Plot on the open board, as the desktop's dialog runs it (DIALOG_PLOT::Plot): the plot
 * settings kept in the board (format, layers, the layers plotted on all, every option), through
 * PCB_PLOTTER.  The request adds what the dialog holds outside the board:
 *
 *   { "job": "plot", "output": "<folder>", "list": "<folder>", "settings": {
 *       "variant": "", "colors": { "F.Cu": "#C83434", "worksheet": "#…", "background": "#…" },
 *       "fine_scale_x": 1.0, "fine_scale_y": 1.0, "width_adjust": 0 } }
 */
static nlohmann::json plotOpenBoard( const nlohmann::json& aRequest )
{
    nlohmann::json settings = aRequest.value( "settings", nlohmann::json::object() );
    wxString       outDir = JX::str( aRequest, "output" );
    wxString       listDir = JX::str( aRequest, "list" );
    JX::JOB_LOG    log;

    PCB_PLOT_PARAMS opts = g_board->GetPlotOptions();

    // The colours of the theme the dialog shows: the default theme with the dialog's colours over it.
    COLOR_SETTINGS colors( *::GetColorSettings( DEFAULT_THEME ) );

    if( settings.contains( "colors" ) && settings["colors"].is_object() )
    {
        for( auto it = settings["colors"].begin(); it != settings["colors"].end(); ++it )
        {
            if( !it.value().is_string() )
                continue;

            COLOR4D color( wxString::FromUTF8( it.value().get<std::string>() ) );
            int     layer = UNDEFINED_LAYER;

            if( it.key() == "worksheet" )
                layer = LAYER_DRAWINGSHEET;
            else if( it.key() == "background" )
                layer = LAYER_PCB_BACKGROUND;
            else
                {
                wxString name = wxString::FromUTF8( it.key() );
                layer = LSET::NameToLayer( name );
            }

            if( layer != UNDEFINED_LAYER )
                colors.SetColor( layer, color );
        }
    }

    opts.SetColorSettings( &colors );
    opts.SetSketchPadLineWidth( g_board->GetDesignSettings().GetLineThickness( F_Fab ) );

    if( !opts.GetLayerSelection().any() )
        return { { "ok", false }, { "code", 1 }, { "error", "No layer selected, Nothing to plot" } };

    opts.SetAutoScale( false );

    switch( opts.GetScaleSelection() )
    {
    default: opts.SetScale( 1 );        break;
    case 0:  opts.SetAutoScale( true ); break;
    case 2:  opts.SetScale( 1.5 );      break;
    case 3:  opts.SetScale( 2 );        break;
    case 4:  opts.SetScale( 3 );        break;
    }

    if( opts.GetFormat() == PLOT_FORMAT::POST )
    {
        double fx = settings.value( "fine_scale_x", 0.0 );
        double fy = settings.value( "fine_scale_y", 0.0 );

        if( fx != 0.0 )
            opts.SetFineScaleAdjustX( fx );

        if( fy != 0.0 )
            opts.SetFineScaleAdjustY( fy );

        opts.SetWidthAdjust( settings.value( "width_adjust", 0 ) );
    }

    wxFileName dir = wxFileName::DirName( outDir );

    if( !dir.DirExists() )
        dir.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

    wxString oldVariant = g_board->GetCurrentVariant();
    bool     ok = false;
    std::string error;

    g_board->SetCurrentVariant( JX::str( settings, "variant" ) );

    try
    {
        PCB_PLOTTER plotter( g_board, &log, opts );
        LSEQ        layers = opts.GetLayerSelection().UIOrder();
        LSEQ        common = opts.GetPlotOnAllLayersSequence();
        bool        oneFile = opts.m_PDFSingle || opts.GetDXFMultiLayeredExportOption();

        ok = plotter.Plot( dir.GetPath(), layers, common, opts.GetUseGerberProtelExtensions(), oneFile, false );
    }
    catch( const IO_ERROR& ioe )
    {
        error = std::string( ioe.What().ToUTF8() );
    }
    catch( const std::exception& e )
    {
        error = e.what();
    }

    g_board->SetCurrentVariant( oldVariant );

    nlohmann::json out = { { "ok", ok && error.empty() }, { "code", ok && error.empty() ? 0 : 1 }, { "messages", log.m_lines } };

    if( !error.empty() )
        out["error"] = error;

    if( !listDir.IsEmpty() )
    {
        nlohmann::json files = nlohmann::json::array();

        JX::listFiles( listDir, wxEmptyString, files );
        out["files"] = files;
    }

    return out;
}


/**
 * The board analyses (pcbnew/analysis: DC voltage drop, thermal map, signal integrity) on the open board, with the request and answer
 * the web editor's TypeScript engines use (analysis/analysis_json.h).
 */
#ifdef __EMSCRIPTEN__
// A long analysis as a job (analysis/analysis_job.h): what it tells goes to Module.jxJobEvent(json), which answers
// 0 go on, 1 stop and keep, 2 cancel; Module.jxJobControl() is asked the same between events.  The worker sets the two
// for the length of a call (web/domains/pcb/engine/worker.ts); the Node hosts do too (engine/node.ts).
EM_JS( int, jx_host_event, ( const char* aJson ), {
    return Module.jxJobEvent ? ( Module.jxJobEvent( UTF8ToString( aJson ) ) | 0 ) : 0;
} );
EM_JS( int, jx_host_control, (), {
    return Module.jxJobControl ? ( Module.jxJobControl() | 0 ) : 0;
} );
EM_JS( int, jx_host_listens, (), {
    return Module.jxJobEvent || Module.jxJobControl ? 1 : 0;
} );
#endif

EMSCRIPTEN_KEEPALIVE const char* jx_analysis( const char* aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );
    ANALYSIS::JOB_HOST host;

#ifdef __EMSCRIPTEN__
    if( jx_host_listens() )
    {
        host.event = []( const nlohmann::json& aEvent ) { return jx_host_event( aEvent.dump().c_str() ); };
        host.control = []() { return jx_host_control(); };
    }
#else
    // The command line: with "job": true each event is a line of its own before the answer, { "event": {...} }.
    // "jobStopAfter": { "events": n, "control": 1 | 2 } answers stop (1) or cancel (2) from the n-th event on (for tests).
    int       heard = 0;
    const int stopAt = request.contains( "jobStopAfter" ) ? request["jobStopAfter"].value( "events", 0 ) : 0;
    const int stopWith = request.contains( "jobStopAfter" ) ? request["jobStopAfter"].value( "control", 1 ) : 0;

    if( request.is_object() && request.value( "job", false ) )
    {
        host.event = [&]( const nlohmann::json& aEvent )
        {
            std::cout << nlohmann::json( { { "event", aEvent } } ).dump() << std::endl;
            heard++;
            return stopAt && heard >= stopAt ? stopWith : 0;
        };
    }
#endif

    if( host.event )
        ANALYSIS::SetJobHost( &host );

    // ActiveRoute reads the ratsnest, which follows the connectivity
    if( request.is_object() && request.value( "kind", std::string() ) == "active_route" )
        syncConnectivity();

    g_result = ANALYSIS::RunAnalysisJson( g_board, request ).dump();
    ANALYSIS::SetJobHost( nullptr );
    return g_result.c_str();
}


EMSCRIPTEN_KEEPALIVE const char* jx_job( const char* aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !request.is_object() )
    {
        g_result = "{\"ok\":false,\"code\":1,\"error\":\"the job request is not JSON\"}";
        return g_result.c_str();
    }

    // The Plot dialog's plot runs on the open board itself, with the plot settings it holds
    if( request.value( "job", std::string() ) == "plot" )
    {
        if( !g_board )
        {
            g_result = "{\"ok\":false,\"code\":1,\"error\":\"no board is open\"}";
            return g_result.c_str();
        }

        double         t0 = emscripten_get_now();
        nlohmann::json answer = plotOpenBoard( request );

        answer["ms"] = emscripten_get_now() - t0;
        g_result = answer.dump();
        return g_result.c_str();
    }

    SETTINGS_MANAGER& manager = kiRuntime();
    std::string       open;

    if( g_board )
    {
        open = std::string( g_board->GetFileName().ToUTF8() );

        if( !jx_save( open.c_str() ) )
        {
            g_result = "{\"ok\":false,\"code\":2,\"error\":\"the open board could not be written\"}";
            return g_result.c_str();
        }

        g_router.reset();
        g_board->ClearProject();
        delete g_board;
        g_board = nullptr;
    }

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    double         t0 = emscripten_get_now();
    nlohmann::json answer = RunEngineJob( request, open );

    answer["ms"] = emscripten_get_now() - t0;

    if( manager.IsProjectOpen() )
        manager.UnloadProject( &manager.Prj(), false );

    if( !open.empty() )
        answer["reloaded"] = jx_load( open.c_str() ) == 1;

    g_result = answer.dump();
    return g_result.c_str();
}


/// Every item the board owns as the whole-item wire change that would carry it, by id.
static std::map<std::string, std::string> boardSnapshot()
{
    std::map<std::string, std::string> out;

    for( BOARD_ITEM* item : g_board->GetItemSet() )
    {
        if( item->Type() == PCB_MARKER_T || item->Type() == PCB_NETINFO_T )
            continue;

        out[std::string( item->m_Uuid.AsString().ToUTF8() )] = PCB_COLLAB::WholeItemChange( item, "MODIFIED" ).dump();
    }

    return out;
}


/**
 * Tools > Update PCB from Schematic on the open board: read a netlist file (the schematic
 * engine's "netlist" job in KiCad format writes it) and bring the board in line with it, with
 * BOARD_NETLIST_UPDATER, the updater of the desktop's dialog and API.
 *
 *   { "netlist": "<file>", "dry_run": false, "lookup_by_timestamp": true,
 *     "replace_footprints": false, "delete_unused": false, "override_locks": false,
 *     "update_fields": true, "remove_extra_fields": false, "transfer_groups": false }
 *
 * Footprints the netlist adds are read from the project's and the global footprint library
 * tables, as on the desktop: the host puts the libraries the netlist names in the file system
 * first.  New footprints are spread beside the board the way the headless API spreads them.
 *
 * The answer: { ok, report: [ { severity, text } ], errors, warnings, new_footprints,
 * changes: [ wire changes that carry the board from what it was to what it is ] }.
 */
EMSCRIPTEN_KEEPALIVE const char* jx_netlist( const char* aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson ? aRequestJson : "{}", nullptr, false );

    if( !g_board || !request.is_object() )
    {
        g_result = "{\"ok\":false,\"error\":\"no board is open\"}";
        return g_result.c_str();
    }

    if( g_router && g_router->Active() )
    {
        g_result = "{\"ok\":false,\"busy\":true}";
        return g_result.c_str();
    }

    syncConnectivity();

    wxString path = wxString::FromUTF8( request.value( "netlist", std::string() ) );
    bool     dryRun = request.value( "dry_run", false );
    bool     byTimestamp = request.value( "lookup_by_timestamp", true );
    bool     replace = request.value( "replace_footprints", false );

    JX::JOB_LOG log;
    NETLIST     netlist;

    netlist.SetFindByTimeStamp( byTimestamp );
    netlist.SetReplaceFootprints( replace );

    // HEADLESS_PCB_CONTEXT::ReadNetlistFromFile
    try
    {
        std::unique_ptr<NETLIST_READER> reader( NETLIST_READER::GetNetlistReader( &netlist, path, wxEmptyString ) );

        if( !reader )
        {
            nlohmann::json err = { { "ok", false }, { "error", "the netlist file could not be opened" } };
            g_result = err.dump();
            return g_result.c_str();
        }

        reader->LoadNetlist();
        LoadNetlistFootprints( g_board, netlist, log );
    }
    catch( const IO_ERROR& ioe )
    {
        nlohmann::json err = { { "ok", false }, { "error", std::string( ioe.What().ToUTF8() ) } };
        g_result = err.dump();
        return g_result.c_str();
    }

    std::map<std::string, std::string> before;

    if( !dryRun )
        before = boardSnapshot();

    BOARD_NETLIST_UPDATER updater( toolManager(), g_board );

    updater.SetReporter( &log );
    updater.SetIsDryRun( dryRun );
    updater.SetWillDrag( false );
    updater.SetLookupByTimestamp( byTimestamp );
    updater.SetDeleteUnusedFootprints( request.value( "delete_unused", false ) );
    updater.SetReplaceFootprints( replace );
    updater.SetTransferGroups( request.value( "transfer_groups", false ) );
    updater.SetOverrideLocks( request.value( "override_locks", false ) );
    updater.SetUpdateFields( request.value( "update_fields", true ) );
    updater.SetRemoveExtraFields( request.value( "remove_extra_fields", false ) );

    // Copper that touches a pad whose net changed takes the new net, as on the desktop: the
    // changes below are read off the board afterwards, so they carry that too.
    bool ok = updater.UpdateNetlist( netlist );

    nlohmann::json changes = nlohmann::json::array();

    if( !dryRun && ok )
    {
        // HEADLESS_PCB_CONTEXT::OnNetlistChanged
        g_board->SynchronizeNetsAndNetClasses( false );
        g_board->GetComponentClassManager().InvalidateComponentClasses();
        g_board->GetComponentClassManager().RebuildRequiredCaches();

        if( std::shared_ptr<DRC_ENGINE> drcEngine = g_board->GetDesignSettings().m_DRCEngine )
        {
            try
            {
                drcEngine->InitEngine( g_board->GetDesignRulesPath() );
            }
            catch( PARSE_ERROR& )
            {
            }
        }

        std::vector<FOOTPRINT*> newFootprints = updater.GetAddedFootprints();

        SpreadFootprints( &newFootprints, { 0, 0 }, true );
        g_board->CompileRatsnest();
    }

    if( !dryRun )
    {
        std::map<std::string, std::string> after = boardSnapshot();

        for( const auto& [id, was] : before )
        {
            if( !after.count( id ) )
            {
                nlohmann::json old = nlohmann::json::parse( was, nullptr, false );
                changes.push_back( { { "kind", "REMOVED" }, { "id", id }, { "typeName", old.value( "typeName", std::string() ) } } );
            }
        }

        for( const auto& [id, now] : after )
        {
            auto it = before.find( id );

            if( it != before.end() && it->second == now )
                continue;

            nlohmann::json change = nlohmann::json::parse( now, nullptr, false );

            change["kind"] = it == before.end() ? "ADDED" : "MODIFIED";
            changes.push_back( std::move( change ) );
        }
    }

    nlohmann::json out = { { "ok", ok },
                           { "report", log.m_lines },
                           { "errors", updater.GetErrorCount() },
                           { "warnings", updater.GetWarningCount() },
                           { "new_footprints", updater.GetNewFootprintCount() },
                           { "changes", std::move( changes ) } };
    g_result = out.dump();
    return g_result.c_str();
}

} // extern "C"

#ifndef __EMSCRIPTEN__
#include <engine/pcb_engine.h>
#endif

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
 *   { "fn": "job", "request": { "job": "gerbers", ... } }   jx_job's answer
 *   { "fn": "netlist", "request": { "netlist": "x.net", ... } }   jx_netlist's answer
 *   { "fn": "analysis", "request": { "kind": "ir_drop", ... } }   jx_analysis's answer
 */
namespace
{
/// The zones of g_board as sorted file text without their uuids (teardrops get fresh ids on every rebuild).
/// The filled area of g_board's zones per layer (mm²), and their outline vertices.
std::map<int, double> fillAreas( long long* aVerts, std::map<std::string, double>* aByZone = nullptr )
{
    std::map<int, double> out;
    *aVerts = 0;

    for( ZONE* zone : g_board->Zones() )
    {
        for( PCB_LAYER_ID layer : zone->GetLayerSet() )
        {
            if( std::shared_ptr<SHAPE_POLY_SET> fill = zone->GetFilledPolysList( layer ) )
            {
                out[layer] += fill->Area() / 1e12;
                *aVerts += fill->TotalVertices();

                if( aByZone && !zone->IsTeardropArea() )
                    ( *aByZone )[zone->m_Uuid.AsStdString() + "/" + std::to_string( layer )] += fill->Area() / 1e12;
                else if( aByZone )
                    ( *aByZone )["teardrops/" + std::to_string( layer )] += fill->Area() / 1e12;
            }
        }
    }

    return out;
}


std::vector<std::string> zoneTexts()
{
    std::vector<std::string> out;

    for( ZONE* zone : g_board->Zones() )
    {
        std::string text = PCB_COLLAB::FormatItemSexpr( zone );
        size_t      at;

        while( ( at = text.find( "(uuid \"" ) ) != std::string::npos )
            text.erase( at, text.find( ')', at ) - at + 1 );

        out.push_back( std::move( text ) );
    }

    std::sort( out.begin(), out.end() );
    return out;
}


double msSince( std::chrono::steady_clock::time_point aStart )
{
    return std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now() - aStart ).count();
}


/**
 * junction_engine --check-host <board> [--units N] [--repeat N]: the desktop's engine-bundle path
 * (pcbnew/engine/pcb_engine.cpp) against this build, on one board.  DRC and Fill All Zones run here and on the
 * bundle JX_ENGINE_BUNDLE names (through JX_ENGINE_HOST), and the markers and zones they leave on the board must be
 * the same.  Prints one JSON line with the verdicts and the times.
 */
int checkHost( int argc, char** argv )
{
    std::string board = argv[2];
    int         units = 0, repeat = 1;

    for( int i = 3; i + 1 < argc; i += 2 )
    {
        if( std::string( argv[i] ) == "--units" )
            units = std::atoi( argv[i + 1] );
        else if( std::string( argv[i] ) == "--repeat" )
            repeat = std::max( 1, std::atoi( argv[i + 1] ) );
    }

    if( !PCB_ENGINE::UseNewerEngine() )
    {
        std::cout << nlohmann::json( { { "error", "no engine bundle (JX_ENGINE_BUNDLE, JX_ENGINE_HOST)" } } ).dump()
                  << std::endl;
        return 2;
    }

    nlohmann::json out = { { "board", board }, { "engine", std::string( PCB_ENGINE::Describe().ToUTF8() ) } };
    auto           load = [&]()
    {
        if( !jx_load( board.c_str() ) )
            throw std::runtime_error( "could not load " + board );
    };

    // DRC: this build, then the bundle on the same board (the markers this build made are not in its file text)
    std::vector<double> nativeDrc, hostDrc, nativeFill, hostFill;
    nlohmann::json      nativeMarkers, hostMarkers;
    std::multiset<std::string> firstNative;
    bool                       nativeRepeatable = true;
    std::string         drcPath = wxFileName::CreateTempFileName( wxS( "jxdrc" ) ).ToStdString();

    for( int r = 0; r < repeat; ++r )
    {
        load();
        auto t = std::chrono::steady_clock::now();
        jx_drc( drcPath.c_str(), 0, units );
        nativeDrc.push_back( msSince( t ) );
        nativeMarkers = nlohmann::json::parse( jx_markers() );

        // KiCad's own repeatability on this board: the same markers on every run of this build?
        std::multiset<std::string> runSet;

        for( const nlohmann::json& m : nativeMarkers )
            runSet.insert( m.dump() );

        if( r == 0 )
            firstNative = runSet;
        else if( runSet != firstNative )
            nativeRepeatable = false;

        DRC_ENGINE*              drcEngine = g_board->GetDesignSettings().m_DRCEngine.get();
        std::vector<PCB_MARKER*> made;
        wxString                 error;

        t = std::chrono::steady_clock::now();
        bool ok = PCB_ENGINE::RunDrc( g_board, drcEngine, units, false,
                                      [&]( PCB_MARKER* aMarker )
                                      {
                                          made.push_back( aMarker );
                                      },
                                      nullptr, &error );
        hostDrc.push_back( msSince( t ) );

        if( !ok )
        {
            out["drc"] = { { "error", std::string( error.ToUTF8() ) } };
            break;
        }

        hostMarkers = nlohmann::json::array();

        // as the DRC dialog does around DRC_TOOL's commit: the markers join the board and its exclusions apply
        for( PCB_MARKER* m : made )
            g_board->Add( m, ADD_MODE::APPEND, true );

        g_board->ResolveDRCExclusions( false );

        for( PCB_MARKER* m : made )
            hostMarkers.push_back( markerJson( m, drcEngine ) );
    }

    wxRemoveFile( drcPath );

    if( !out.contains( "drc" ) )
    {
        // the order the engines report in is the providers' order on both; compare as lists
        out["drc"] = { { "identical", nativeMarkers == hostMarkers },
                       { "markers", nativeMarkers.size() },
                       { "host_markers", hostMarkers.size() } };

        // the same markers in another order (a provider's threads finish in any order)
        std::multiset<std::string> a, b;

        for( const nlohmann::json& m : nativeMarkers )
            a.insert( m.dump() );

        for( const nlohmann::json& m : hostMarkers )
            b.insert( m.dump() );

        out["drc"]["same_set"] = a == b;
        out["drc"]["native_repeatable"] = repeat > 1 ? nlohmann::json( nativeRepeatable ) : nlohmann::json();
        nlohmann::json onlyNative = nlohmann::json::array(), onlyHost = nlohmann::json::array();

        for( const std::string& m : a )
        {
            if( !b.count( m ) && onlyNative.size() < 3 )
                onlyNative.push_back( nlohmann::json::parse( m ) );
        }

        for( const std::string& m : b )
        {
            if( !a.count( m ) && onlyHost.size() < 3 )
                onlyHost.push_back( nlohmann::json::parse( m ) );
        }

        out["drc"]["only_native"] = onlyNative;
        out["drc"]["only_host"] = onlyHost;

        if( nativeMarkers != hostMarkers )
        {
            for( size_t i = 0; i < std::max( nativeMarkers.size(), hostMarkers.size() ); ++i )
            {
                nlohmann::json a = i < nativeMarkers.size() ? nativeMarkers[i] : nlohmann::json();
                nlohmann::json b = i < hostMarkers.size() ? hostMarkers[i] : nlohmann::json();

                if( a != b )
                {
                    out["drc"]["first_difference"] = { { "index", i }, { "native", a }, { "host", b } };
                    break;
                }
            }
        }
    }

    // Fill All Zones (teardrops rebuilt first)
    std::vector<std::string> nativeZones, hostZones;
    std::map<int, double>    nativeAreas, hostAreas;
    long long                nativeVerts = 0, hostVerts = 0;
    std::map<std::string, double> nativeByZone, hostByZone;

    for( int r = 0; r < repeat; ++r )
    {
        load();
        auto t = std::chrono::steady_clock::now();
        jx_fill( 1 );
        nativeFill.push_back( msSince( t ) );
        nativeZones = zoneTexts();
        nativeAreas = fillAreas( &nativeVerts, &nativeByZone );

        load();
        BOARD_COMMIT commit( toolManager() );
        wxString     error;

        t = std::chrono::steady_clock::now();
        bool ok = PCB_ENGINE::FillAllZones( g_board, commit, nullptr, nullptr, &error );

        if( ok )
            commit.Push( _( "Fill Zone(s)" ), ZONE_FILL_OP );
        else
            commit.Revert();

        hostFill.push_back( msSince( t ) );

        if( !ok )
        {
            out["fill"] = { { "error", std::string( error.ToUTF8() ) } };
            break;
        }

        hostZones = zoneTexts();
        hostAreas = fillAreas( &hostVerts, &hostByZone );
    }

    if( !out.contains( "fill" ) )
    {
        out["fill"] = { { "identical", nativeZones == hostZones },
                        { "zones", nativeZones.size() },
                        { "host_zones", hostZones.size() } };

        double worst = 0.0;

        for( const auto& [layer, area] : nativeAreas )
            worst = std::max( worst, std::abs( area - hostAreas[layer] ) );

        out["fill"]["max_layer_area_diff_mm2"] = worst;

        nlohmann::json zonesOff = nlohmann::json::array();

        for( const auto& [id, area] : nativeByZone )
        {
            double other = hostByZone.count( id ) ? hostByZone[id] : -1.0;

            if( std::abs( area - other ) > 1e-3 && zonesOff.size() < 5 )
                zonesOff.push_back( { { "zone", id }, { "native", area }, { "host", other } } );
        }

        out["fill"]["zones_off"] = zonesOff;
        out["fill"]["vertices"] = nativeVerts;
        out["fill"]["host_vertices"] = hostVerts;

        for( size_t i = 0; i < std::min( nativeZones.size(), hostZones.size() ); ++i )
        {
            if( nativeZones[i] != hostZones[i] )
            {
                size_t at = 0;

                while( at < nativeZones[i].size() && at < hostZones[i].size() && nativeZones[i][at] == hostZones[i][at] )
                    ++at;

                size_t from = at > 200 ? at - 200 : 0;
                out["fill"]["first_difference"] = { { "zone", i },
                                                    { "native", nativeZones[i].substr( from, 400 ) },
                                                    { "host", hostZones[i].substr( from, 400 ) } };
                break;
            }
        }
    }

    auto best = []( const std::vector<double>& v )
    {
        return v.empty() ? 0.0 : *std::min_element( v.begin(), v.end() );
    };

    out["ms"] = { { "drc_native", best( nativeDrc ) }, { "drc_host", best( hostDrc ) },
                  { "fill_native", best( nativeFill ) }, { "fill_host", best( hostFill ) } };

    std::cout << out.dump() << std::endl;
    return 0;
}
} // namespace


int main( int argc, char** argv )
{
    if( !jx_init( 1 ) )
        return 1;

    if( argc >= 3 && std::string( argv[1] ) == "--check-host" )
    {
        try
        {
            return checkHost( argc, argv );
        }
        catch( const std::exception& e )
        {
            std::cout << nlohmann::json( { { "error", e.what() } } ).dump() << std::endl;
            return 1;
        }
    }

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
            else if( fn == "drag_ratsnest" )
                out = jx_drag_ratsnest( cmd.value( "request", nlohmann::json::object() ).dump().c_str() );
            else if( fn == "teardrops" )
                out = jx_teardrops( cmd.value( "request", nlohmann::json::object() ).dump().c_str() );
            else if( fn == "counts" )
                out = jx_counts();
            else if( fn == "version" )
                out = jx_version();
            else if( fn == "fill" )
                out = jx_fill( cmd.value( "teardrops", 1 ) );
            else if( fn == "zone_changes" )
                out = jx_zone_changes();
            else if( fn == "markers" )
                out = jx_markers();
            else if( fn == "drc" )
                out = jx_drc( path.c_str(), cmd.value( "allTrackErrors", false ) ? 1 : 0, cmd.value( "units", 0 ) );
            else if( fn == "save" )
                out = std::to_string( jx_save( path.c_str() ) );
            else if( fn == "netlist" )
                out = jx_netlist( cmd.value( "request", nlohmann::json::object() ).dump().c_str() );
            else if( fn == "analysis" )
                out = jx_analysis( cmd.value( "request", nlohmann::json::object() ).dump().c_str() );
            else if( fn == "job" )
                out = jx_job( cmd.value( "request", nlohmann::json::object() ).dump().c_str() );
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
