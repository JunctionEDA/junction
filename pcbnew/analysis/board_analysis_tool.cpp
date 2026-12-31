/*
 * This program source code file is part of Junction, a KiCad fork.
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

#include "board_analysis_tool.h"
#include <map>
#include "dialog_route_planner.h"
#include "dialog_main_paths.h"
#include "dialog_board_analysis.h"
#include "dialog_thermal_3d.h"
#include "dialog_em_simulation.h"
#include "dialog_inspect_checks.h"
#include "dialog_inspect_more.h"
#include "dialog_constraint_manager.h"
#include <collab/dialog_requirements.h>
#include <collab/dialog_vendor_bom.h>
#include <collab/collab_vendor_parts.h>
#include "vendor_bom_board.h"
#include <footprint_library_adapter.h>
#include <view/view_controls.h>
#include <project_pcb.h>
#include <pcb_field.h>
#include <wx/filename.h>
#include <footprint.h>
#include "dialog_body_clearance.h"
#include "dialog_ar_inspect.h"
#include "dialog_tools_menu.h"
#include "dialog_enclosure.h"
#include "dialog_layout_reuse.h"
#include "dialog_layout_candidates.h"
#include "analysis_json.h"
#include <collab/collab_auth.h>
#include <collab/collab_session.h>
#include <widgets/wx_infobar.h>
#include <wx/weakref.h>
#include <wx/app.h>
#include "collab/pcb_collab_tool.h"
#include "off_grid.h"
#include "board_extras.h"
#include "dialog_panelize.h"
#include "panel_point_probe.h"

#include <pcb_track.h>
#include <pad.h>
#include <zone.h>
#include <wx/aui/framemanager.h>
#include <tool/conditional_menu.h>
#include <math/util.h>
#include <tool/selection_conditions.h>

#include <board_commit.h>
#include <gal/graphics_abstraction_layer.h>
#include <pcb_draw_panel_gal.h>
#include <tools/pcb_selection_tool.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <wx/msgdlg.h>

#include <pcb_edit_frame.h>
#include <tools/pcb_actions.h>


BOARD_ANALYSIS_TOOL::BOARD_ANALYSIS_TOOL() : PCB_TOOL_BASE( "pcbnew.BoardAnalysis" )
{
}


BOARD_ANALYSIS_TOOL::~BOARD_ANALYSIS_TOOL() = default;


bool BOARD_ANALYSIS_TOOL::Init()
{
    PCB_TOOL_BASE::Init();

    // the canvas's right-click menu: Analyze Point, beside the net items, wherever the click is
    if( PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>() )
    {
        CONDITIONAL_MENU& menu = selTool->GetToolMenu().GetMenu();
        menu.AddItem( PCB_ACTIONS::analyzePoint, SELECTION_CONDITIONS::ShowAlways, 100 );
    }

    return true;
}


/// The Point Analysis pane of the frame (PCB_EDIT_FRAME adds it with the other panes).
static PANEL_POINT_PROBE* pointProbePane( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return nullptr;

    wxAuiPaneInfo& pane = aFrame->GetAuiManager().GetPane( PANEL_POINT_PROBE::PaneName() );
    return pane.IsOk() ? dynamic_cast<PANEL_POINT_PROBE*>( pane.window ) : nullptr;
}


void BOARD_ANALYSIS_TOOL::Reset( RESET_REASON aReason )
{
    PCB_EDIT_FRAME* frame = dynamic_cast<PCB_EDIT_FRAME*>( getEditFrame<PCB_BASE_FRAME>() );

    if( !frame )
        return;

    // the probes were of the old board
    if( aReason == MODEL_RELOAD )
    {
        if( PANEL_POINT_PROBE* probe = pointProbePane( frame ) )
            probe->BoardChanged();
    }

    if( !m_liveDrc )
        m_liveDrc = std::make_unique<LIVE_DRC>( frame );

    // a new board: follow it (the old one's live markers went with it)
    m_liveDrc->Attach();
}


template <class DIALOG>
static void showOne( PCB_EDIT_FRAME* aFrame, const wxString& aName )
{
    if( wxWindow* open = wxWindow::FindWindowByName( aName, aFrame ) )
    {
        open->Show();
        open->Raise();
        return;
    }

    DIALOG* dlg = new DIALOG( aFrame );
    dlg->SetName( aName );
    dlg->Show( true );
}


int BOARD_ANALYSIS_TOOL::SignalIntegrity( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_SIGNAL_INTEGRITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionSignalIntegrity" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::PowerIntegrity( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_POWER_INTEGRITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionPowerIntegrity" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ThermalMap( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_THERMAL_MAP>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionThermalMap" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::Thermal3d( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_THERMAL_3D>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionThermal3d" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::EmSimulation( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_EM_SIMULATION>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionEmSimulation" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ManufacturingChecks( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_MANUFACTURING_CHECKS>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionManufacturingChecks" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ClearanceMatrix( const TOOL_EVENT& aEvent )
{
    DIALOG_CLEARANCE_MATRIX dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::OffGridItems( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_OFF_GRID>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionOffGridItems" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::RoutePlanner( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_ROUTE_PLANNER>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionRoutePlanner" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::MainPathView( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_MAIN_PATHS>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionMainPathView" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ReliabilityAnalysis( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_RELIABILITY>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionReliability" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::AlignToGrid( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*     frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_SELECTION&      sel = selTool->GetSelection();

    if( sel.Empty() )
    {
        frame->ShowInfoBarMsg( _( "Select the items to put on the grid first." ) );
        return 0;
    }

    std::vector<BOARD_ITEM*> items;

    for( EDA_ITEM* it : sel )
    {
        if( it->IsBOARD_ITEM() )
            items.push_back( static_cast<BOARD_ITEM*>( it ) );
    }

    VECTOR2D            grid = frame->GetCanvas()->GetGAL()->GetGridSize();
    ANALYSIS::GRID_SPEC spec;
    spec.gx = grid.x / 1e6;
    spec.gy = ( grid.y > 0 ? grid.y : grid.x ) / 1e6;

    BOARD_COMMIT commit( frame );
    int          n = 0;

    try
    {
        n = ANALYSIS::AlignToGrid( frame->GetBoard(), items, spec,
                                   [&]( BOARD_ITEM* aItem ) { commit.Modify( aItem ); } );
    }
    catch( const ANALYSIS::ANALYSIS_ERROR& e )
    {
        frame->ShowInfoBarError( wxString::FromUTF8( e.what() ) );
        return 0;
    }

    if( n )
        commit.Push( _( "Align to Grid" ) );

    return 0;
}


int BOARD_ANALYSIS_TOOL::DesignRuleSets( const TOOL_EVENT& aEvent )
{
    DIALOG_RULE_SETS dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::LibraryDrift( const TOOL_EVENT& aEvent )
{
    DIALOG_LIBRARY_DRIFT dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::ToggleLiveDrc( const TOOL_EVENT& aEvent )
{
    if( !m_liveDrc )
        m_liveDrc = std::make_unique<LIVE_DRC>( getEditFrame<PCB_EDIT_FRAME>() );

    m_liveDrc->Toggle();
    return 0;
}


int BOARD_ANALYSIS_TOOL::PrintedElectronics( const TOOL_EVENT& aEvent )
{
    DIALOG_PRINTED_ELECTRONICS dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::TestpointManager( const TOOL_EVENT& aEvent )
{
    DIALOG_TESTPOINT_MANAGER dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::EnclosureFromBoard( const TOOL_EVENT& aEvent )
{
    DIALOG_ENCLOSURE dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::ReuseLayout( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*     frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_COLLAB_TOOL*    collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
    wxString            anchor;

    for( EDA_ITEM* it : selTool->GetSelection() )
    {
        if( it->Type() == PCB_FOOTPRINT_T )
            anchor = static_cast<FOOTPRINT*>( it )->GetReference();
        else if( it->GetParent() && it->GetParent()->Type() == PCB_FOOTPRINT_T )
            anchor = static_cast<FOOTPRINT*>( it->GetParent() )->GetReference();
    }

    DIALOG_LAYOUT_REUSE dlg( frame, anchor, collab ? collab->ProjectId() : wxString(),
                             collab ? collab->DocId() : wxString() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::Panelize( const TOOL_EVENT& aEvent )
{
    showOne<DIALOG_PANELIZE>( getEditFrame<PCB_EDIT_FRAME>(), wxS( "JunctionPanelize" ) );
    return 0;
}


int BOARD_ANALYSIS_TOOL::AlignHolesToCentres( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*     frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_SELECTION&      sel = selTool->GetSelection();

    std::vector<BOARD_ITEM*> items;
    FOOTPRINT*               target = nullptr;
    int                      parts = 0;

    for( EDA_ITEM* it : sel )
    {
        if( !it->IsBOARD_ITEM() )
            continue;

        BOARD_ITEM* bi = static_cast<BOARD_ITEM*>( it );

        if( ANALYSIS::IsHoleItem( bi ) )
            items.push_back( bi );
        else if( bi->Type() == PCB_FOOTPRINT_T )
        {
            target = static_cast<FOOTPRINT*>( bi );
            parts++;
        }
    }

    if( items.empty() )
    {
        frame->ShowInfoBarMsg( _( "Select the vias and mounting holes to line up first (and one part, to line them "
                                  "all up with it)." ) );
        return 0;
    }

    if( parts > 1 )
        target = nullptr;   // several parts: each hole takes the part it sits over

    std::vector<ANALYSIS::CENTRE_MOVE> moves;
    std::vector<ANALYSIS::CENTRE_SKIP> skipped;
    ANALYSIS::PlanAlignToCentres( frame->GetBoard(), items, target, "both", moves, skipped );

    if( !moves.empty() )
    {
        BOARD_COMMIT commit( frame );

        for( const ANALYSIS::CENTRE_MOVE& m : moves )
        {
            commit.Modify( m.item );
            m.item->Move( m.delta );
        }

        commit.Push( _( "Align Vias and Holes to Part Centres" ) );
    }

    if( !skipped.empty() )
    {
        frame->ShowInfoBarMsg( wxString::Format( _( "%d moved, %d left where they were (not over a part, or "
                                                    "locked)." ),
                                                 (int) moves.size(), (int) skipped.size() ) );
    }
    else if( moves.empty() )
    {
        frame->ShowInfoBarMsg( _( "The selected vias and holes are already on their parts' centres." ) );
    }

    return 0;
}


int BOARD_ANALYSIS_TOOL::OptimizeSwaps( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*  frame = getEditFrame<PCB_EDIT_FRAME>();
    DIALOG_PIN_SWAPS dlg( frame );

    if( dlg.ShowModal() != wxID_OK || !dlg.Applied() )
        return 0;

    // the schematic follows: Update Schematic from PCB shows every change first
    wxString msg = wxString::Format( _( "%d pads changed net on the board. Update the schematic now so its pins carry "
                                        "the same nets? Update Schematic from PCB shows every change first (keep "
                                        "\"Net names\" and the pin and unit swap options ticked)." ),
                                     dlg.Applied() );

    if( wxMessageBox( msg, _( "Optimize Pin and Gate Swaps" ), wxYES_NO | wxICON_QUESTION, frame ) == wxYES )
        m_toolMgr->RunAction( ACTIONS::updateSchematicFromPcb );

    return 0;
}


int BOARD_ANALYSIS_TOOL::AutoplaceFootprints( const TOOL_EVENT& aEvent )
{
    DIALOG_AUTOPLACE dlg( getEditFrame<PCB_EDIT_FRAME>() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::ConstraintManager( const TOOL_EVENT& aEvent )
{
    DIALOG_CONSTRAINT_MANAGER::Open( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


/// What the vendor dialogs (common/collab/dialog_vendor_bom.cpp) need from the board editor.
static VENDOR_HOST boardVendorHost( PCB_EDIT_FRAME* frame, TOOL_MANAGER* aToolMgr )
{
    PCB_COLLAB_TOOL* collab = aToolMgr->GetTool<PCB_COLLAB_TOOL>();
    VENDOR_HOST      host;
    host.isSch = false;
    host.what = _( "this board" );
    host.projectName = frame->Prj().GetProjectName();
    host.projectId = collab ? collab->ProjectId() : wxString();
    host.projectLibrary = COLLAB_VENDOR_PARTS::LibraryNickname( frame->Prj() );
    host.parts = [frame]() { return ANALYSIS::BoardBomParts( frame->GetBoard() ); };

    using FIELDS_BY_ID = std::map<std::string, nlohmann::json>;

    // Match the web editor's hidden vendor fields. Resolve a reviewed batch before changing any footprint.
    host.SetAssignments( [frame]( const FIELDS_BY_ID& aFields, const wxString& aLabel, bool aRequireAll )
    {
        std::map<std::string, FOOTPRINT*> fps;

        for( FOOTPRINT* fp : frame->GetBoard()->Footprints() )
        {
            std::string id( fp->m_Uuid.AsString().ToUTF8() );

            if( aFields.contains( id ) )
                fps.emplace( id, fp );
        }

        if( fps.empty() || ( aRequireAll && fps.size() != aFields.size() ) )
            return false;

        BOARD_COMMIT commit( frame );

        for( const auto& [id, fp] : fps )
        {
            commit.Modify( fp );

            for( const auto& [name, value] : aFields.at( id ).items() )
            {
                if( !value.is_string() || value.get<std::string>().empty() || name == "Datasheet" )
                    continue;

                wxString n = wxString::FromUTF8( name ), v = wxString::FromUTF8( value.get<std::string>() );

                if( PCB_FIELD* f = fp->GetField( n ) )
                {
                    f->SetText( v );
                    continue;
                }

                PCB_FIELD* f = new PCB_FIELD( fp, FIELD_T::USER, n );
                f->SetText( v );
                f->SetVisible( false );
                f->SetLayer( fp->IsFlipped() ? B_Fab : F_Fab );
                f->SetPosition( fp->GetPosition() );
                fp->Add( f );
            }
        }

        commit.Push( aLabel );
        return true;
    } );

    host.show = [frame]( const std::vector<std::string>& aIds )
    {
        frame->GetToolManager()->RunAction( ACTIONS::selectionClear );
        EDA_ITEMS items;

        for( FOOTPRINT* fp : frame->GetBoard()->Footprints() )
        {
            if( std::find( aIds.begin(), aIds.end(), std::string( fp->m_Uuid.AsString().ToUTF8() ) ) != aIds.end() )
                items.push_back( fp );
        }

        if( !items.empty() )
        {
            frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );
            frame->FocusOnItem( static_cast<BOARD_ITEM*>( items.front() ) );
        }
    };

    // a saved library's part: its footprint into the project's vendor library, then on the cursor
    host.place = [frame]( const nlohmann::json& aPart, const wxString& aNickname, wxString& aError )
    {
        wxString nick = COLLAB_VENDOR_PARTS::LibraryNickname( frame->Prj() );
        LIB_ID   id;

        if( !COLLAB_VENDOR_PARTS::InstallFootprint( frame->Prj(), aPart, nick, id, aError ) || !id.IsValid() )
        {
            if( aError.IsEmpty() )
                aError = _( "No vendor publishes a footprint for this part." );

            return false;
        }

        if( FOOTPRINT_LIBRARY_ADAPTER* footprints = PROJECT_PCB::FootprintLibAdapter( &frame->Prj() ) )
        {
            footprints->AsyncLoad();
            footprints->BlockUntilLoaded();
            footprints->RefreshChangedLibraries();
        }

        FOOTPRINT* fp = frame->LoadFootprint( id );

        if( !fp )
        {
            aError = wxString::Format( _( "The footprint %s could not be loaded." ), id.Format().wx_str() );
            return false;
        }

        if( aPart.contains( "fields" ) && aPart["fields"].is_object() )
        {
            for( const auto& [name, value] : aPart["fields"].items() )
            {
                if( !value.is_string() || value.get<std::string>().empty() || fp->GetField( wxString::FromUTF8( name ) ) )
                    continue;

                PCB_FIELD* f = new PCB_FIELD( fp, FIELD_T::USER, wxString::FromUTF8( name ) );
                f->SetText( wxString::FromUTF8( value.get<std::string>() ) );
                f->SetVisible( false );
                f->SetLayer( F_Fab );
                fp->Add( f );
            }
        }

        if( aPart.contains( "value" ) && aPart["value"].is_string() && !aPart["value"].get<std::string>().empty() )
            fp->SetValue( wxString::FromUTF8( aPart["value"].get<std::string>() ) );

        BOARD_COMMIT          commit( frame );
        KIGFX::VIEW_CONTROLS* vc = frame->GetCanvas()->GetViewControls();
        VECTOR2D              cursor = vc->GetCursorPosition();
        commit.Add( fp );
        vc->SetCrossHairCursorPosition( VECTOR2D( 0, 0 ), false );
        frame->PlaceFootprint( fp );
        fp->SetPosition( VECTOR2I( 0, 0 ) );
        vc->SetCrossHairCursorPosition( cursor, false );
        commit.Push( _( "Place Vendor Part" ) );
        frame->Raise();
        frame->GetToolManager()->PostAction( PCB_ACTIONS::placeFootprint, fp );

        wxString server = COLLAB_SESSION::ServerUrl();
        COLLAB_VENDOR_PARTS::RememberRecent( server, COLLAB_AUTH::StoredToken( server ), aPart );
        return true;
    };

    return host;
}


int BOARD_ANALYSIS_TOOL::VendorBom( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    ShowVendorParts( frame, boardVendorHost( frame, m_toolMgr ), false );
    return 0;
}


int BOARD_ANALYSIS_TOOL::VendorLibraries( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME* frame = getEditFrame<PCB_EDIT_FRAME>();
    ShowVendorParts( frame, boardVendorHost( frame, m_toolMgr ), true );
    return 0;
}


int BOARD_ANALYSIS_TOOL::Requirements( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*  frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_COLLAB_TOOL* collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
    wxString         project = collab ? collab->ProjectId() : wxString();

    if( project.IsEmpty() )
    {
        wxMessageBox( _( "Requirements are kept for an online project. Open the board from Online Projects (or "
                         "share it) to keep its requirements." ),
                      _( "Requirements" ), wxOK | wxICON_INFORMATION, frame );
        return 0;
    }

    REQUIREMENTS_HOST host;
    host.selectedRefs = [frame]()
    {
        std::vector<wxString> refs;

        for( EDA_ITEM* it : frame->GetCurrentSelection() )
        {
            FOOTPRINT* fp = it->Type() == PCB_FOOTPRINT_T ? static_cast<FOOTPRINT*>( it )
                                                          : dynamic_cast<FOOTPRINT*>( it->GetParent() );

            if( fp && !fp->GetReference().IsEmpty() )
                refs.push_back( fp->GetReference() );
        }

        return refs;
    };
    host.showRefs = [frame]( const std::set<wxString>& aRefs )
    {
        EDA_ITEMS items;

        for( FOOTPRINT* fp : frame->GetBoard()->Footprints() )
        {
            if( aRefs.count( fp->GetReference() ) )
                items.push_back( fp );
        }

        frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

        if( !items.empty() )
            frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );
    };

    host.runAssertions = [frame]( const nlohmann::json& aRequest )
    {
        nlohmann::json rq = aRequest;
        rq["kind"] = "design_assertions";
        return ANALYSIS::RunAnalysisJson( frame->GetBoard(), rq );
    };
    host.showItems = [frame]( const std::vector<std::string>& aIds, const std::optional<std::pair<double, double>>& aAt )
    {
        EDA_ITEMS items;

        for( const std::string& id : aIds )
        {
            BOARD_ITEM* it = frame->GetBoard()->ResolveItem( KIID( id ), true );

            if( it && it->Type() != PCB_NETINFO_T )
                items.push_back( it );
        }

        frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

        if( !items.empty() )
            frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );

        if( aAt )
            frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( aAt->first ), pcbIUScale.mmToIU( aAt->second ) ) );
    };

    DIALOG_REQUIREMENTS dlg( frame, project, host );
    dlg.ShowModal();
    return 0;
}


void BOARD_ANALYSIS_TOOL::AssertionsAfterSave()
{
    PCB_EDIT_FRAME*  frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_COLLAB_TOOL* collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
    wxString         project = collab ? collab->ProjectId() : wxString();
    wxString         docId = collab ? collab->DocId() : wxString();

    if( project.IsEmpty() || !frame )
        return;

    wxWeakRef<PCB_EDIT_FRAME> alive( frame );

    // the requirements are read off the UI thread, the board is measured on it, the outcome is kept off it again
    COLLAB_SESSION::Get().RunAsync(
            [project, docId, alive]()
            {
                nlohmann::json list = ANALYSIS::FetchAssertions( project );

                if( list.empty() || !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [project, docId, alive, list]()
                        {
                            if( !alive || !alive->GetBoard() )
                                return;

                            nlohmann::json rq = nlohmann::json::object();
                            rq["kind"] = "design_assertions";
                            rq["assertions"] = list;
                            nlohmann::json run = ANALYSIS::RunAnalysisJson( alive->GetBoard(), rq );

                            if( !run.is_object() || !run.contains( "results" ) || !run["results"].is_array() )
                                return;

                            // say which requirements fail, the ones this save broke first
                            std::map<long long, bool> was;

                            for( const nlohmann::json& r : list )
                                if( r.contains( "was" ) )
                                    was[r.value( "id", 0LL )] = r["was"].get<bool>();

                            wxString broke, failing;
                            int      failed = 0;

                            for( const nlohmann::json& r : run["results"] )
                            {
                                if( r.value( "pass", false ) )
                                    continue;

                                failed++;
                                wxString key = wxString::FromUTF8( r.value( "key", std::string() ) );
                                auto     it = was.find( r.value( "id", 0LL ) );
                                wxString& to = it != was.end() && it->second ? broke : failing;
                                to << ( to.IsEmpty() ? wxS( "" ) : wxS( ", " ) ) << key;
                            }

                            if( !broke.IsEmpty() )
                            {
                                alive->GetInfoBar()->ShowMessageFor( wxString::Format( _( "Design assertions that now fail: %s (Inspect > Requirements... has the "
                                                                                          "figures)." ), broke ),
                                                                     10000, wxICON_WARNING );
                            }
                            else if( failed )
                            {
                                alive->SetStatusText( wxString::Format( _( "%d design assertions fail: %s" ), failed, failing ) );
                            }

                            COLLAB_SESSION::Get().RunAsync( [project, docId, run]() { ANALYSIS::KeepAssertionResults( project, docId, run ); } );
                        } );
            } );
}


int BOARD_ANALYSIS_TOOL::LayoutCandidates( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*          frame = getEditFrame<PCB_EDIT_FRAME>();
    PCB_SELECTION_TOOL*      selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>();
    PCB_COLLAB_TOOL*         collab = m_toolMgr->GetTool<PCB_COLLAB_TOOL>();
    std::vector<std::string> refs;

    if( frame->GetBoard()->Footprints().empty() )
    {
        frame->ShowInfoBarMsg( _( "Layout Candidates: the board has no footprints" ) );
        return 0;
    }

    for( EDA_ITEM* it : selTool->GetSelection() )
    {
        if( it->Type() == PCB_FOOTPRINT_T )
            refs.push_back( std::string( static_cast<FOOTPRINT*>( it )->GetReference().ToUTF8() ) );
    }

    DIALOG_LAYOUT_CANDIDATES dlg( frame, refs, collab ? collab->ProjectId() : wxString(), collab ? collab->DocId() : wxString() );
    dlg.ShowModal();
    return 0;
}


int BOARD_ANALYSIS_TOOL::BodyClearance( const TOOL_EVENT& aEvent )
{
    DIALOG_BODY_CLEARANCE::Open( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


int BOARD_ANALYSIS_TOOL::ArInspect( const TOOL_EVENT& aEvent )
{
    DIALOG_AR_INSPECT::Toggle( getEditFrame<PCB_EDIT_FRAME>() );
    return 0;
}


int BOARD_ANALYSIS_TOOL::AnalyzePoint( const TOOL_EVENT& aEvent )
{
    PCB_EDIT_FRAME*    frame = getEditFrame<PCB_EDIT_FRAME>();
    PANEL_POINT_PROBE* probe = pointProbePane( frame );

    if( !probe )
        return 0;

    // the point: where the context menu was opened (or the mouse was, for a hotkey); the cursor from the menu bar
    VECTOR2D pos = aEvent.HasPosition() ? aEvent.Position() : getViewControls()->GetCursorPosition( false );
    VECTOR2I at( KiROUND( pos.x ), KiROUND( pos.y ) );

    // the item right-clicked (the right click selects what is under it), when it is copper under the point
    wxString     item;
    PCB_LAYER_ID layer = UNDEFINED_LAYER;

    if( PCB_SELECTION_TOOL* selTool = m_toolMgr->GetTool<PCB_SELECTION_TOOL>() )
    {
        PCB_SELECTION& sel = selTool->GetSelection();

        if( sel.Size() == 1 && sel.Front()->IsBOARD_ITEM() )
        {
            BOARD_ITEM* bi = static_cast<BOARD_ITEM*>( sel.Front() );
            KICAD_T     type = bi->Type();
            int         slop = KiROUND( getView()->ToWorld( 4.0 ) );

            PCB_LAYER_ID active = frame->GetActiveLayer();
            bool         under = false;

            if( type == PCB_TRACE_T || type == PCB_ARC_T || type == PCB_VIA_T || type == PCB_PAD_T )
            {
                under = bi->HitTest( at, slop );
            }
            else if( type == PCB_ZONE_T )
            {
                // a zone is under the point where its fill is (its own HitTest is its outline)
                ZONE* zone = static_cast<ZONE*>( bi );

                for( PCB_LAYER_ID l : zone->GetLayerSet().CuStack() )
                {
                    if( zone->HitTestFilledArea( l, at, slop ) )
                    {
                        under = true;

                        if( l == active || layer == UNDEFINED_LAYER )
                            layer = l;
                    }
                }
            }

            if( under )
            {
                item = bi->m_Uuid.AsString();

                if( type == PCB_TRACE_T || type == PCB_ARC_T )
                    layer = bi->GetLayer();
                else if( type != PCB_ZONE_T && IsCopperLayer( active ) && bi->IsOnLayer( active ) )
                    layer = active;
            }
        }
    }

    wxAuiPaneInfo& pane = frame->GetAuiManager().GetPane( PANEL_POINT_PROBE::PaneName() );

    if( !pane.IsShown() )
    {
        pane.Show( true );
        frame->GetAuiManager().Update();
    }

    probe->Probe( at, layer, item );
    return 0;
}


void BOARD_ANALYSIS_TOOL::setTransitions()
{
    Go( &BOARD_ANALYSIS_TOOL::SignalIntegrity, PCB_ACTIONS::signalIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::PowerIntegrity, PCB_ACTIONS::powerIntegrity.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ThermalMap, PCB_ACTIONS::thermalMap.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::Thermal3d, PCB_ACTIONS::thermal3d.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::EmSimulation, PCB_ACTIONS::emSimulation.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ManufacturingChecks, PCB_ACTIONS::manufacturingChecks.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ClearanceMatrix, PCB_ACTIONS::clearanceMatrix.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::OffGridItems, PCB_ACTIONS::offGridItems.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AlignToGrid, PCB_ACTIONS::alignToGrid.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ReliabilityAnalysis, PCB_ACTIONS::reliabilityAnalysis.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::RoutePlanner, PCB_ACTIONS::routePlanner.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::MainPathView, PCB_ACTIONS::mainPathView.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::DesignRuleSets, PCB_ACTIONS::designRuleSets.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::LibraryDrift, PCB_ACTIONS::libraryDrift.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ToggleLiveDrc, PCB_ACTIONS::toggleLiveDrc.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::PrintedElectronics, PCB_ACTIONS::printedElectronics.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ConstraintManager, PCB_ACTIONS::constraintManager.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::Requirements, PCB_ACTIONS::requirements.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::BodyClearance, PCB_ACTIONS::bodyClearance.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ArInspect, PCB_ACTIONS::arInspect.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AnalyzePoint, PCB_ACTIONS::analyzePoint.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::TestpointManager, PCB_ACTIONS::testpointManager.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::EnclosureFromBoard, PCB_ACTIONS::enclosureFromBoard.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::ReuseLayout, PCB_ACTIONS::reuseLayout.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::LayoutCandidates, PCB_ACTIONS::layoutCandidates.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::Panelize, PCB_ACTIONS::panelize.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AlignHolesToCentres, PCB_ACTIONS::alignHolesToCentres.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::OptimizeSwaps, PCB_ACTIONS::optimizeSwaps.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::AutoplaceFootprints, PCB_ACTIONS::autoplaceFootprints.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::VendorBom, PCB_ACTIONS::vendorBom.MakeEvent() );
    Go( &BOARD_ANALYSIS_TOOL::VendorLibraries, PCB_ACTIONS::vendorLibraries.MakeEvent() );
}
